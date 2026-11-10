/** Synthetic Electron focus regression: no SSH or production credentials. */
const { app, BrowserWindow } = require('electron');
const { mkdtempSync, mkdirSync, writeFileSync } = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const assert = require('node:assert/strict');
const esbuild = require('esbuild');
const root = path.resolve(__dirname, '..');
const temp = mkdtempSync(path.join(os.tmpdir(), 'inapp-confirm-'));
for (const [key, name] of Object.entries({HOME:'home',XDG_CONFIG_HOME:'config',XDG_CACHE_HOME:'cache',XDG_DATA_HOME:'data'})) {
  process.env[key] = path.join(temp, name); mkdirSync(process.env[key], {recursive:true});
}
app.setPath('userData', path.join(temp, 'userdata'));
app.disableHardwareAcceleration();
async function run() {
  const source = `import {askConfirm,askFields} from ${JSON.stringify(path.join(root,'src/renderer/ask-dialog.ts'))};
    window.start=async()=>{window.approved=await askConfirm('Create master key','Prepare master key?');
      if(window.approved)window.result=await askFields('Create master key',[{label:'Optional master key passphrase',type:'password',optional:true}]);};`;
  // Bundle the application code, not a rewritten copy of its modal.
  const entry = path.join(temp,'entry.ts');writeFileSync(entry,source);
  const bundle = path.join(temp,'bundle.js');
  await esbuild.build({entryPoints:[entry],outfile:bundle,bundle:true,platform:'browser',format:'iife',logLevel:'silent'});
  await app.whenReady();
  const win = new BrowserWindow({show:true,width:850,height:610,webPreferences:{nodeIntegration:false,contextIsolation:true,sandbox:true,backgroundThrottling:false}});
  const html = '<html><body style="font:16px sans-serif;padding:30px"><h1>SSH key test</h1><style>.plugin-dialog{width:520px;border:1px solid #aaa;border-radius:12px;padding:20px;background:#fff;color:#111}.plugin-dialog-body{padding:12px}.plugin-field{display:flex;flex-direction:column;margin:16px 0}.plugin-password-wrap{position:relative;display:block}.plugin-password-wrap input{padding:10px;padding-right:48px;color:#111;-webkit-text-fill-color:#111;caret-color:#111;font-size:16px;-webkit-text-security:disc}.plugin-password-eye{position:absolute;right:4px;top:50%;transform:translateY(-50%);background:#eee;border:1px solid #ccc;width:37px;height:34px}.pet-delete-actions{display:flex;gap:12px;justify-content:flex-end}</style><button id="start">Create master key</button><script>'+require('node:fs').readFileSync(bundle,'utf8')+'</script><script>document.querySelector("#start").onclick=()=>window.start()</script></body></html>';
  const htmlFile=path.join(temp,'fixture.html');writeFileSync(htmlFile,html);await win.loadFile(htmlFile);
  const js = text => win.webContents.executeJavaScript(text);
  const wait = async expr => {for(let i=0;i<80;i++){const value=await js(expr);if(value)return value;await new Promise(r=>setTimeout(r,75));}throw new Error('Timed out: '+expr);};
  await js('document.querySelector("#start").click()');
  await wait('!!document.querySelector("dialog.plugin-dialog")');
  assert.equal(await js('document.activeElement.textContent'),'OK');
  await js('document.querySelector("dialog.plugin-dialog .btn-solid").click()');
  await wait('!!document.querySelector("dialog.plugin-dialog input[type=password]")');
  const point=await js('document.querySelector("dialog.plugin-dialog input").getBoundingClientRect().toJSON()');
  const x=Math.round(point.x+point.width/2),y=Math.round(point.y+point.height/2);
  win.webContents.sendInputEvent({type:'mouseDown',x,y,button:'left',clickCount:1});
  win.webContents.sendInputEvent({type:'mouseUp',x,y,button:'left',clickCount:1});
  await new Promise(r=>setTimeout(r,120));
  assert.equal(await js('document.activeElement.type'),'password');
  for(const ch of 'example')win.webContents.sendInputEvent({type:'char',keyCode:ch});
  await new Promise(r=>setTimeout(r,120));
  assert.equal(await js('document.querySelector("dialog.plugin-dialog input").value'),'example');
  const image=path.join(root,'.tmp/inapp-confirm/master-key-focus.png');mkdirSync(path.dirname(image),{recursive:true});
  writeFileSync(image,(await win.webContents.capturePage()).toPNG());
  const eye=await js('!!document.querySelector("dialog.plugin-dialog .plugin-password-eye[aria-pressed=false]")');
  assert.equal(eye,true);
  await js('document.querySelector("dialog.plugin-dialog .plugin-password-eye").click()');
  assert.equal(await js('document.querySelector("dialog.plugin-dialog input").type'),'text');
  const shown=path.join(root,'.tmp/inapp-confirm/master-key-shown.png');
  writeFileSync(shown,(await win.webContents.capturePage()).toPNG());
  await js('document.querySelector("dialog.plugin-dialog .plugin-password-eye").click()');
  assert.equal(await js('document.querySelector("dialog.plugin-dialog input").type'),'password');
  await js('document.querySelector("dialog.plugin-dialog .btn-solid").click()');
  assert.deepEqual(await wait('Array.isArray(window.result)?window.result:null'),['example']);
  await js('window.result=null;document.querySelector("#start").click()');
  await wait('!!document.querySelector("dialog.plugin-dialog")');
  await js('document.querySelector("dialog.plugin-dialog .btn-solid").click()');
  await wait('!!document.querySelector("dialog.plugin-dialog input[type=password]")');
  await js('document.querySelector("dialog.plugin-dialog .btn-solid").click()');
  assert.deepEqual(await wait('Array.isArray(window.result)?window.result:null'),['']);
  console.log('PASS: click, focus, typing and blank password; screenshot: '+image);
  win.destroy();app.quit();
}
run().catch(error=>{console.error(error);app.exit(1)});
