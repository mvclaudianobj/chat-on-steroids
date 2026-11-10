// Opt-in, isolated *native* app.relaunch smoke. No real accounts, secrets or sessions.
// Run with MARKSPANEL_NATIVE_TEST_PROFILE pointing at a fresh throwaway directory.
const { app, BrowserWindow, dialog, safeStorage } = require('electron');
const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert/strict');
const root = path.resolve(__dirname, '..');
const profile = process.env.MARKSPANEL_NATIVE_TEST_PROFILE;
if (!profile || !path.isAbsolute(profile) || !path.basename(profile).startsWith('marks-native-auth-')) {
  throw new Error('A dedicated marks-native-auth- profile is required');
}
fs.mkdirSync(profile, { recursive: true, mode: 0o700 });
fs.chmodSync(profile, 0o700);
const phaseFile = path.join(profile, 'phase.json');
const initial = !fs.existsSync(phaseFile);
const { defaultConfig, merge } = require('./fixtures/app-defaults.cjs');
if (initial) fs.writeFileSync(path.join(profile, 'config.json'), JSON.stringify(merge(defaultConfig(), {
  ui: { autoConnect: false, minimizeToTray: false, language: 'pt-BR' },
  multiAgent: { enabled: false, recoverAgentTabs: false }, goal: { enabled: false }
})), { mode: 0o600 });
process.env.CLF_BRIDGE_PORTS = '0';
app.setPath('userData', profile);
app.setAppPath(root);
app.disableHardwareAcceleration();
const email = 'native-qa@example.invalid';
const token = 'native-qa-only-token';
const userId = 'native-qa-owner';
safeStorage.isAsyncEncryptionAvailable = async () => true;
safeStorage.encryptStringAsync = async value => Buffer.concat([Buffer.from('v11'), Buffer.from(value)]);
safeStorage.decryptStringAsync = async value => ({ result: value.subarray(3).toString(), shouldReEncrypt: false });
let calls = 0;
let ownerReady = false;
let releaseOwnerReady = () => {};
const ownerReadyGate = new Promise(resolve => { releaseOwnerReady = resolve; });
let loginForm = false;
let recoveryPrompt = false;
let consentPrompt = false;
let finished = false;
const timer = setTimeout(() => {
  console.error('MARKSPANEL_NATIVE_RELAUNCH_TIMEOUT', JSON.stringify({ initial, calls, ownerReady, loginForm, recoveryPrompt, consentPrompt }));
  app.exit(1);
}, 95_000);
const oldFetch = global.fetch;
global.fetch = async (url, options = {}) => {
  const endpoint = String(url);
  if (endpoint === 'https://marks.ia.br/auth/device/login') {
    assert.equal(initial, true);
    assert.deepEqual(JSON.parse(options.body), { email, password: 'native-fixture-password' });
    return new Response(JSON.stringify({ access_token: token, refresh_token: 'native-fixture-refresh', token_type: 'Bearer', expires_in: 3600 }), { status: 200 });
  }
  if (endpoint === 'https://marks.ia.br/api/user') {
    calls += 1;
    assert.equal(options.headers.authorization, 'Bearer ' + token);
    if (initial && calls === 2) {
      await ownerReadyGate;
      return new Response(JSON.stringify({ error: 'temporary_offline' }), { status: 503 });
    }
    if (initial && calls === 3) fs.writeFileSync(phaseFile, JSON.stringify({ phase: 'relaunchRequested', at: Date.now() }), { mode: 0o600 });
    return new Response(JSON.stringify({ id: userId, email }), { status: 200 });
  }
  if (endpoint.startsWith('https://marks.ia.br/')) throw new Error('Unexpected synthetic auth request');
  return oldFetch(url, options);
};
const nativeDialog = dialog.showMessageBox.bind(dialog);
dialog.showMessageBox = async (...args) => {
  const options = args.at(-1);
  if (initial && options?.title === 'Chat Marks — autenticação interrompida') {
    assert.equal(ownerReady, true);
    assert.equal(fs.existsSync(path.join(profile, 'state', 'markspanel-recovery-hold.json')), true);
    recoveryPrompt = true;
    return { response: 0, checkboxChecked: false };
  }
  if (!initial && options?.title === 'Chat Marks — retomar após desconexão') {
    assert.equal(options.defaultId, 1);
    assert.equal(fs.existsSync(path.join(profile, 'state', 'markspanel-recovery-hold.json')), true);
    consentPrompt = true;
    return { response: 0, checkboxChecked: false };
  }
  return nativeDialog(...args);
};
app.on('browser-window-created', (_event, win) => {
  win.webContents.on('did-finish-load', () => {
    const url = win.webContents.getURL();
    if (initial && url.endsWith('/markspanel-login.html')) {
      void win.webContents.executeJavaScript(`(() => {
        const form=document.getElementById('passwordForm'),e=document.getElementById('email'),p=document.getElementById('password');
        if (!form||!e||!p||!window.markspanelAuth?.password)throw Error('login fixture not available');
        e.value=${JSON.stringify(email)};p.value='native-fixture-password';return true;
      })()`).then(() => {
        loginForm = true;
        void win.webContents.executeJavaScript(`document.getElementById('passwordForm').requestSubmit();true`).catch(() => {});
      }).catch(error => { console.error('MARKSPANEL_NATIVE_LOGIN_FORM_FAIL', error.message); app.exit(1); });
      return;
    }
    if (url.includes('markspanel-login') || !(/index\.html|localhost:5173\/$/.test(url))) return;
    void win.webContents.executeJavaScript('Boolean(window.api && document.getElementById("sidebarCompany"))').then(ready => {
      if (!ready) return;
      ownerReady = true;
      if (initial) { releaseOwnerReady(); return; }
      assert.equal(consentPrompt, true);
      assert.equal(fs.existsSync(path.join(profile, 'state', 'markspanel-recovery-hold.json')), false);
      fs.writeFileSync(phaseFile, JSON.stringify({ phase: 'PASS', auth: 'synthetic', consent: true, nativeRelaunch: true }), { mode: 0o600 });
      finished = true;
      console.log('MARKSPANEL_NATIVE_RELAUNCH_PASS', JSON.stringify({ realRelaunch: true, consentBeforeMainWindow: true, syntheticOnly: true }));
      app.exit(0);
    }).catch(error => { console.error('MARKSPANEL_NATIVE_OWNER_FAIL', error.message); app.exit(1); });
  });
});
process.on('exit', code => {
  clearTimeout(timer);
  if (initial) {
    console.log('MARKSPANEL_NATIVE_STAGE1_EXIT', JSON.stringify({ code, calls, loginForm, recoveryPrompt }));
    if (code === 0 && !(loginForm && recoveryPrompt && calls >= 3)) process.exitCode = 1;
  }
  if (!initial && code === 0 && !finished) process.exitCode = 1;
});
require(path.join(root, 'out/main/index.js'));
