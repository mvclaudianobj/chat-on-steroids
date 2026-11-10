// Opt-in Electron verification. All login credentials and HTTP replies are synthetic.
// Run only from a disposable development copy, never against the installed profile.
const { app, BrowserWindow, dialog, safeStorage } = require('electron');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const assert = require('node:assert/strict');
const root = path.resolve(__dirname, '..');
const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'marks-auth-recovery-'));
const { defaultConfig, merge } = require('./fixtures/app-defaults.cjs');
const { installPetMarkspanelLogin } = require('./fixtures/pet-markspanel-login.cjs');
let loginDone = false;
let mainVisible = false;
let suspended = false;
let protectedIpcDenied = false;
let recoveryHoldSaved = false;
let relaunches = 0;
let checks = 0;
let finished = false;
const watchdog = setTimeout(() => {
  console.error('MARKSPANEL_RECOVERY_TIMEOUT', { loginDone, mainVisible, suspended, relaunches, checks });
  app.exit(1);
}, 105_000);
fs.chmodSync(profile, 0o700);
fs.writeFileSync(path.join(profile, 'config.json'), JSON.stringify(merge(defaultConfig(), {
  ui: { autoConnect: false, minimizeToTray: false, language: 'pt-BR' },
  multiAgent: { enabled: false, recoverAgentTabs: false }, goal: { enabled: false }
})), { mode: 0o600 });
app.setPath('userData', profile);
app.setAppPath(root);
app.disableHardwareAcceleration();
process.env.CLF_BRIDGE_PORTS = '0';
const assertLogin = installPetMarkspanelLogin({ app, BrowserWindow, safeStorage });
const fixtureFetch = global.fetch;
global.fetch = async (url, options) => {
  if (String(url) === 'https://marks.ia.br/api/user') {
    checks += 1;
    if (checks === 3) return new Response(JSON.stringify({ error: 'temporary_outage' }), { status: 503 });
  }
  return fixtureFetch(url, options);
};
const nativeDialog = dialog.showMessageBox.bind(dialog);
dialog.showMessageBox = async (...args) => {
  const options = args.at(-1);
  if (options?.title !== 'Chat Marks — autenticação interrompida') return nativeDialog(...args);
  assert.equal(options.buttons?.[0], 'Tentar reconectar');
  assert.match(options.detail, /ferramentas.*agentes.*aprovações.*conexões/i);
  assert.equal(checks, 3, 'one offline verification must trigger exactly one recovery dialog');
  const holdPath = path.join(profile, 'state', 'markspanel-recovery-hold.json');
  assert.equal(fs.existsSync(holdPath), true, 'durable recovery hold must exist BEFORE showing retry');
  const hold = JSON.parse(fs.readFileSync(holdPath, 'utf8'));
  assert.equal(hold.version, 1);
  assert.match(hold.identityHash, /^[a-f0-9]{64}$/);
  assert.equal(JSON.stringify(hold).includes('access'), false);
  recoveryHoldSaved = true;
  const owner = BrowserWindow.getAllWindows().find(win => !win.isDestroyed() &&
    !win.webContents.getURL().includes('markspanel-login') && /index\.html|localhost:5173\/$/.test(win.webContents.getURL()));
  assert.ok(owner, 'the desktop owner window must remain open during recovery');
  const replies = await owner.webContents.executeJavaScript('Promise.all([window.api.connect(), window.api.getState(), window.api.notificationWhatsAppStart(), window.api.company({ action: "view" }), window.api.cliChatSend("codex", null, "synthetic only")])');
  assert.equal(replies.length, 5);
  for (const reply of replies) {
    assert.equal(reply.ok, false, 'renderer IPC cannot act without MarksPanel proof');
    assert.match(reply.error, /MarksPanel.*blocked/i);
  }
  protectedIpcDenied = true;
  suspended = true;
  return { response: 0, checkboxChecked: false };
};
app.relaunch = () => { relaunches += 1; };
app.on('browser-window-created', (_event, win) => {
  win.webContents.on('did-finish-load', () => {
    if (win.isDestroyed() || win.webContents.getURL().includes('markspanel-login')) return;
    if (!/index\.html|localhost:5173\/$/.test(win.webContents.getURL())) return;
    void win.webContents.executeJavaScript('Boolean(document.body && window.api)').then(ready => {
      if (ready) { mainVisible = true; assertLogin(); loginDone = true; }
    }).catch(() => {});
  });
});
process.on('exit', code => {
  clearTimeout(watchdog);
  fs.rmSync(profile, { recursive: true, force: true });
  if (code === 0) {
    finished = loginDone && mainVisible && suspended && protectedIpcDenied && recoveryHoldSaved && relaunches === 1 && checks === 4;
    if (!finished) {
      console.error('MARKSPANEL_RECOVERY_INCOMPLETE', { loginDone, mainVisible, suspended, protectedIpcDenied, recoveryHoldSaved, relaunches, checks });
      process.exitCode = 1;
    } else console.log('MARKSPANEL_RECOVERY_ELECTRON_PASS', JSON.stringify({ syntheticLogin: true, windowOpenDuringOutage: true, protectedIpcDenied: true, recoveryDialog: true, holdPersisted: recoveryHoldSaved, validatedRelaunches: relaunches, checks }));
  }
});
require(path.join(root, 'out/main/index.js'));
