// Isolated Electron resume-consent smoke. Synthetic MarksPanel account only.
const { app, BrowserWindow, dialog, safeStorage } = require('electron');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { createHash } = require('node:crypto');
const assert = require('node:assert/strict');
const root = path.resolve(__dirname, '..');
const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'marks-auth-hold-'));
const holdPath = path.join(profile, 'state', 'markspanel-recovery-hold.json');
const { defaultConfig, merge } = require('./fixtures/app-defaults.cjs');
fs.chmodSync(profile, 0o700);
fs.mkdirSync(path.dirname(holdPath), { recursive: true });
fs.writeFileSync(path.join(profile, 'config.json'), JSON.stringify(merge(defaultConfig(), {
  ui: { autoConnect: false, minimizeToTray: false, language: 'pt-BR' },
  multiAgent: { enabled: false, recoverAgentTabs: false }, goal: { enabled: false }
})), { mode: 0o600 });
fs.writeFileSync(holdPath, JSON.stringify({ version: 1,
  identityHash: createHash('sha256').update('pet-probe-user').update('\0').update('pet-probe@example.invalid').digest('hex'),
  at: Date.now()
}), { mode: 0o600 });
process.env.CLF_BRIDGE_PORTS = '0';
app.setPath('userData', profile);
app.setAppPath(root);
app.disableHardwareAcceleration();
const assertLogin = require('./fixtures/pet-markspanel-login.cjs').installPetMarkspanelLogin({ app, BrowserWindow, safeStorage });
let consentSeen = false;
let mainWindowReady = false;
let completed = false;
const originalDialog = dialog.showMessageBox.bind(dialog);
dialog.showMessageBox = async (...args) => {
  const choice = args.at(-1);
  if (choice?.title !== 'Chat Marks — retomar após desconexão') return originalDialog(...args);
  assertLogin();
  assert.equal(choice.defaultId, 1, 'no automatic resumption');
  assert.equal(choice.cancelId, 1, 'cancel must not grant access');
  assert.deepEqual(choice.buttons, ['Autorizar retomada', 'Manter suspenso e sair']);
  assert.equal(mainWindowReady, false, 'no owner UI before consent');
  assert.equal(fs.existsSync(holdPath), true, 'hold must persist until explicit authorization');
  consentSeen = true;
  return { response: 0, checkboxChecked: false };
};
const watchdog = setTimeout(() => {
  console.error('MARKSPANEL_HOLD_TIMEOUT', { consentSeen, mainWindowReady });
  app.exit(1);
}, 75_000);
app.on('browser-window-created', (_event, win) => {
  win.webContents.on('did-finish-load', () => {
    const url = win.webContents.getURL();
    if (win.isDestroyed() || url.includes('markspanel-login')) return;
    if (!/index\.html|localhost:5173\/$/.test(url)) return;
    void win.webContents.executeJavaScript('Boolean(document.body && window.api)').then(ready => {
      if (!ready || completed) return;
      assert.equal(consentSeen, true);
      assert.equal(fs.existsSync(holdPath), false, 'explicit consent must clear the hold before startup');
      mainWindowReady = true;
      completed = true;
      console.log('MARKSPANEL_HOLD_ELECTRON_PASS', JSON.stringify({ syntheticLogin: true,
        blockedUntilOwnerConsent: true, holdClearedBeforeMainWindow: true }));
      app.exit(0);
    }).catch(error => { console.error('MARKSPANEL_HOLD_ERROR', error?.message); app.exit(1); });
  });
});
process.on('exit', code => {
  clearTimeout(watchdog);
  fs.rmSync(profile, { recursive: true, force: true });
  if (code === 0 && !completed) process.exitCode = 1;
});
require(path.join(root, 'out/main/index.js'));
