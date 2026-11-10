// QA ONLY. Import from the main entry of a disposable `npm run dev` snapshot.
// Synthetic bearer and owners; never shares production profile or real secrets.
const { app, BrowserWindow, dialog, safeStorage } = require('electron');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'marks-auth-reauth-'));
fs.chmodSync(profile, 0o700);
const { defaultConfig, merge } = require('./fixtures/app-defaults.cjs');
const configPatch = {
  ui: { autoConnect: false, minimizeToTray: false, language: 'pt-BR' },
  multiAgent: { enabled: false, recoverAgentTabs: false }, goal: { enabled: false }
};
// Electron-Vite's in-process CJS transform cannot run esbuild.buildSync while
// initializing main on some Linux hosts. Prepare the default fixture with Node
// before `npm run dev`; the unbundled standalone test keeps the usual path.
const config = process.env.MARKSPANEL_QA_CONFIG_FILE
  ? JSON.parse(fs.readFileSync(process.env.MARKSPANEL_QA_CONFIG_FILE, 'utf8'))
  : merge(defaultConfig(), configPatch);
fs.writeFileSync(path.join(profile, 'config.json'), JSON.stringify(config), { mode: 0o600 });
app.setPath('userData', profile);
app.disableHardwareAcceleration();
process.env.CLF_BRIDGE_PORTS = '0';

const ownerEmail = 'owner-reauth@example.invalid';
const otherEmail = 'other-reauth@example.invalid';
const credentials = { owner: 'qa-only-owner-token', other: 'qa-only-other-token' };
const result = { firstLogin: false, revoked: false, mainVisible: false, ownerMismatchRejected: false,
  recoveredSameOwner: false, protectedIpcDenied: false, relaunch: false, loginWindows: 0,
  authRequests: 0, profileChecks: 0, holdPersisted: false };
let owner = null;
let unblockOwner = () => {};
const ownerLoaded = new Promise(resolve => { unblockOwner = resolve; });
let done = false;
const expire = setTimeout(() => {
  console.error('MARKSPANEL_REAUTH_TIMEOUT', JSON.stringify(result));
  app.exit(1);
}, 95_000);
safeStorage.isAsyncEncryptionAvailable = async () => true;
safeStorage.encryptStringAsync = async value => Buffer.concat([Buffer.from('v11'), Buffer.from(value)]);
safeStorage.decryptStringAsync = async value => ({ result: value.subarray(3).toString(), shouldReEncrypt: false });
const nativeFetch = global.fetch;
global.fetch = async (url, options = {}) => {
  const endpoint = String(url);
  if (endpoint === 'https://marks.ia.br/auth/device/login') {
    result.authRequests++;
    const input = JSON.parse(options.body);
    assert.equal(input.password, 'fixture-only');
    assert.equal(input.email, result.authRequests === 2 ? otherEmail : ownerEmail);
    result.firstLogin = true;
    const key = input.email === ownerEmail ? 'owner' : 'other';
    return new Response(JSON.stringify({ access_token: credentials[key], refresh_token: 'fixture-refresh',
      token_type: 'Bearer', expires_in: 3600 }), { status: 200 });
  }
  if (endpoint === 'https://marks.ia.br/api/user') {
    result.profileChecks++;
    const bearer = options.headers.authorization;
    if (result.profileChecks === 2) {
      await ownerLoaded;
      assert.equal(bearer, 'Bearer ' + credentials.owner);
      result.revoked = true;
      return new Response(JSON.stringify({ error: 'revoked' }), { status: 401 });
    }
    const other = bearer === 'Bearer ' + credentials.other;
    assert.ok(other || bearer === 'Bearer ' + credentials.owner);
    if (result.profileChecks === 4 && !other && result.ownerMismatchRejected) result.recoveredSameOwner = true;
    return new Response(JSON.stringify({ id: other ? 'synthetic-other' : 'synthetic-owner',
      email: other ? otherEmail : ownerEmail }), { status: 200 });
  }
  if (endpoint.startsWith('https://marks.ia.br/')) throw Error('Unexpected authentication endpoint');
  return nativeFetch(url, options);
};
const fail = (reason) => {
  if (done) return;
  done = true;
  console.error('MARKSPANEL_REAUTH_FAIL', reason, JSON.stringify(result));
  app.exit(1);
};
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const waitFor = async (action, label) => {
  for (const deadline = Date.now() + 16_000; Date.now() < deadline;) {
    if (await action()) return;
    await sleep(80);
  }
  throw Error('Timeout: ' + label);
};
const nativeDialog = dialog.showMessageBox.bind(dialog);
dialog.showMessageBox = async (...args) => {
  const options = args.at(-1);
  if (options?.title !== 'Chat Marks — autenticação interrompida') return nativeDialog(...args);
  try {
    assert.equal(result.revoked, true);
    assert.equal(result.mainVisible, true);
    assert.match(options.detail, /revogou|recusou/);
    assert.deepEqual(options.buttons, ['Tentar reconectar', 'Entrar novamente', 'Sair']);
    assert.equal(options.defaultId, 1, 'revocation must require interactive sign-in');
    assert.equal(owner.isDestroyed(), false);
    assert.equal(owner.isVisible(), true);
    const hold = JSON.parse(fs.readFileSync(path.join(profile, 'state', 'markspanel-recovery-hold.json'), 'utf8'));
    assert.match(hold.identityHash, /^[a-f0-9]{64}$/);
    result.holdPersisted = true;
    const replies = await owner.webContents.executeJavaScript('Promise.all([window.api.connect(),window.api.getState()])');
    assert.equal(replies.length, 2);
    for (const reply of replies) {
      assert.equal(reply.ok, false, 'protected IPC call must be rejected after loss of proof');
      assert.match(reply.error, /MarksPanel.*blocked/i);
    }
    result.protectedIpcDenied = true;
    return { response: 1, checkboxChecked: false };
  } catch (error) {
    fail('native recovery dialog: ' + error.message);
    return { response: 2, checkboxChecked: false };
  }
};
app.relaunch = () => { result.relaunch = true; };

function submitLogin(win, email) {
  return win.webContents.executeJavaScript(`(() => {
    const e=document.getElementById('email'), p=document.getElementById('password'), f=document.getElementById('passwordForm');
    if (!e||!p||!f||!window.markspanelAuth?.password) throw Error('real login form or preload missing');
    e.value=${JSON.stringify(email)};p.value='fixture-only';f.requestSubmit();return true;
  })()`);
}
app.on('browser-window-created', (_event, win) => {
  win.webContents.on('did-finish-load', () => {
    const url = win.webContents.getURL();
    if (url.endsWith('/markspanel-login.html')) {
      result.loginWindows++;
      if (result.loginWindows === 1) {
        void submitLogin(win, ownerEmail).catch(error => fail('initial login: ' + error.message));
      } else if (result.loginWindows === 2) {
        void (async () => {
          await submitLogin(win, otherEmail).catch(() => {});
          await waitFor(async () => {
            if (win.isDestroyed()) throw Error('wrong-owner login window closed');
            const notice = await win.webContents.executeJavaScript(`document.getElementById('notice')?.textContent?.trim()||''`);
            return /Falha na autenticação|Falha na autorização/i.test(notice);
          }, 'reject wrong owner');
          result.ownerMismatchRejected = !win.isDestroyed();
          await submitLogin(win, ownerEmail).catch(() => {});
        })().catch(error => fail('reauth: ' + error.message));
      } else fail('unexpected login window');
      return;
    }
    if (!(/index\.html|localhost:5173\/$/.test(url))) return;
    owner = win;
    void win.webContents.executeJavaScript(`Boolean(window.api && document.getElementById('sidebarCompany'))`)
      .then(ready => {
        if (!ready) return;
        result.mainVisible = win.isVisible();
        unblockOwner();
      }).catch(error => fail('owner window: ' + error.message));
  });
});
process.on('exit', code => {
  clearTimeout(expire);
  const pass = code === 0 && result.firstLogin && result.revoked && result.mainVisible &&
    result.ownerMismatchRejected && result.recoveredSameOwner && result.protectedIpcDenied && result.holdPersisted && result.relaunch &&
    result.loginWindows === 2 && result.authRequests === 3 && result.profileChecks === 4;
  console.log(pass ? 'MARKSPANEL_REAUTH_DEV_PASS' : 'MARKSPANEL_REAUTH_DEV_FAIL', JSON.stringify({ ...result, exitCode: code }));
  if (!pass) process.exitCode = 1;
  // This is an isolated temporary profile, never the actual Chat Marks userData.
  try { fs.rmSync(profile, { recursive: true, force: true }); } catch { /* test-only cleanup */ }
});
console.log('MARKSPANEL_REAUTH_QA_FIXTURE_LOADED');
