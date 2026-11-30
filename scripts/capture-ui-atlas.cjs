// Synthetic before/after UI atlas for the 2.1.55.2 design work.
// Usage: npx electron scripts/capture-ui-atlas.cjs <output-dir>
// Uses the production renderer over readme-fixture only; it never opens the CEO's userData.
const fs = require('node:fs');
const path = require('node:path');
const { app, BrowserWindow } = require('electron');
const { fixtureServer, root } = require('./fixtures/readme-fixture.cjs');

const output = path.resolve(process.argv[2] || '/tmp/chatmarks-ui-atlas');
const quick = process.env.ATLAS_QUICK === '1';
const languages = process.env.ATLAS_LANGUAGE ? [process.env.ATLAS_LANGUAGE] : quick ? ['en'] : ['en', 'pt-BR'];
const themes = process.env.ATLAS_THEME ? [process.env.ATLAS_THEME] : quick ? ['dark'] : ['light', 'dark'];
const widths = process.env.ATLAS_WIDTH ? [Number(process.env.ATLAS_WIDTH)] : quick ? [1280] : [1280, 900];
const height = 900;
const files = [];
app.setPath('userData', path.join('/tmp', `chatmarks-ui-atlas-runtime-${process.pid}`));

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
app.whenReady().then(async () => {
  const server = await fixtureServer({ sidebar: true });
  let win;
  try {
    fs.mkdirSync(output, { recursive: true });
    // CLIProxyAPI has a conditional sidebar subitem. The synthetic-only branch exposes
    // its Settings panel without enabling modules or calling any native service.
    if (process.env.ATLAS_MODULE_CLI_ONLY === '1') {
      for (const width of widths) for (const language of languages) for (const theme of themes) {
        win = new BrowserWindow({ show: false, width, height,
          webPreferences: { sandbox: true, backgroundThrottling: false, zoomFactor: 1 } });
        await win.loadURL(`${server.resolvedUrls.local[0]}fixture.html?atlas=1&lang=${encodeURIComponent(language)}`);
        let ready = false;
        for (let i = 0; i < 300; i++) {
          ready = await win.webContents.executeJavaScript('Boolean(window.ready && document.getElementById("newChat")?.getAttribute("aria-haspopup") === "menu")');
          if (ready) break;
          await sleep(50);
        }
        if (!ready) throw new Error('CLIProxy synthetic renderer did not reach ready state');
        await sleep(750);
        await win.webContents.executeJavaScript(`(async () => {
          document.getElementById('whatsNewDone')?.click();
          for (const dialog of document.querySelectorAll('dialog[open]')) dialog.close();
          const state = (await window.api.getState()).data;
          state.config.ui.theme = ${JSON.stringify(theme)};
          window.pushState?.(state);
        })()`);
        await sleep(150);
        await win.webContents.executeJavaScript(`document.getElementById('workspaceSettings').click()`);
        let settingsReady = false;
        for (let i = 0; i < 300; i++) {
          settingsReady = await win.webContents.executeJavaScript('document.querySelector(".app")?.dataset.screen === "settings"');
          if (settingsReady) break;
          await sleep(50);
        }
        if (!settingsReady) throw new Error('CLIProxy synthetic Settings screen failed to open');
        await sleep(300);
        const screen = await win.webContents.executeJavaScript(`(() => {
          document.querySelector('.app').dataset.screen = 'settings';
          document.querySelector('.sidebar-brand').hidden = true;
          document.getElementById('sidebarPrimary').hidden = true;
          document.getElementById('tabs').hidden = false;
          document.getElementById('settingsFindBox').hidden = false;
          document.getElementById('backToChat').hidden = false;
          document.querySelector('.sidebar-sessions').hidden = true;
          document.getElementById('newChat').hidden = true;
          document.querySelectorAll('.panel').forEach(panel => panel.classList.toggle('is-active', panel.dataset.panel === 'module-cli-proxy'));
          document.querySelectorAll('.row-menu').forEach(menu => menu.remove());
          document.getElementById('tabs').scrollTop = 0;
          return {screen: document.querySelector('.app').dataset.screen,
            active: document.getElementById('moduleCliPageTitle')?.closest('.panel')?.classList.contains('is-active')};
        })()`);
        if (screen.screen !== 'settings' || !screen.active)
          throw new Error(`CLIProxy synthetic panel did not become visible: ${JSON.stringify(screen)}`);
        const name = `settings-module-cli-proxy-${width}-${theme}-${language}`.toLowerCase();
        win.showInactive();
        await sleep(250);
        fs.writeFileSync(path.join(output, `${name}.png`), (await win.webContents.capturePage(undefined, { stayHidden: true, stayAwake: true })).toPNG());
        win.hide();
        console.log(`CLIProxy synthetic atlas ${name}`);
        win.destroy(); win = undefined;
      }
      return;
    }
    const js = code => win.webContents.executeJavaScript(code);
    const until = async (predicate, what) => {
      for (let i = 0; i < 300; i++) { if (await js(predicate)) return; await sleep(50); }
      throw new Error(`timed out: ${what}`);
    };
    const settle = () => js('document.fonts.ready.then(() => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(() => setTimeout(r, 250)))))');
    const capture = async (name, region) => {
      await settle();
      const safe = name.replace(/[^a-z0-9-]+/gi, '-').toLowerCase();
      const file = `${safe}.png`;
      fs.writeFileSync(path.join(output, file), (await win.webContents.capturePage(region, { stayHidden: true, stayAwake: true })).toPNG());
      files.push(file);
    };

    // Rodada 2: independent Settings windows avoid language/theme switching crashes.
    if (process.env.ATLAS_R2_SETTINGS_ONLY === '1') {
      app.on('window-all-closed', () => undefined);
      for (const width of widths) for (const language of languages) for (const theme of themes) {
        win = new BrowserWindow({ show: false, width, height,
          webPreferences: { sandbox: true, backgroundThrottling: false, zoomFactor: 1 } });
        try {
          await win.loadURL(`${server.resolvedUrls.local[0]}fixture.html?atlas=1&lang=${encodeURIComponent(language)}`);
          await until('window.ready && document.querySelector(".app")', 'synthetic Settings renderer');
          await sleep(600);
          await js(`document.getElementById('whatsNewDone')?.click(); for(const d of document.querySelectorAll('dialog[open]')) d.close()`);
          await js(`(async () => {
            const state = (await window.api.getState()).data;
            state.config.ui.theme = ${JSON.stringify(theme)};
            window.pushState?.(state);
            document.getElementById('workspaceSettings')?.click();
          })()`);
          await until('document.querySelector(".app").dataset.screen === "settings"', 'Settings view');
          const tabs = await js(`Array.from(document.querySelectorAll('#tabs [data-tab]')).map(b => b.dataset.tab)`);
          for (const tab of tabs) {
            await js(`document.querySelector('#tabs [data-tab="${tab}"]')?.click()`);
            await sleep(100);
            await capture(`r2-settings-${tab}-${width}-${theme}-${language}`);
          }
          console.log(`Rodada2 Settings ${width}/${theme}/${language}: ${tabs.length} pages`);
        } finally { win.destroy(); win = undefined; }
      }
    }
    // Focused synthetic Network & remote access page atlas; never touches live userData.
    if (process.env.ATLAS_NETWORK_VNC_ONLY === '1') {
      app.on('window-all-closed', () => undefined);
      for (const width of widths) for (const language of languages) for (const theme of themes) {
        win = new BrowserWindow({ show: false, width, height,
          webPreferences: { sandbox: true, backgroundThrottling: false, zoomFactor: 1 } });
        try {
          await win.loadURL(`${server.resolvedUrls.local[0]}fixture.html?atlas=1&lang=${encodeURIComponent(language)}`);
          await until('window.ready && document.querySelector(".app")', 'synthetic Network & remote access renderer');
          await sleep(600);
          await js(`document.getElementById('whatsNewDone')?.click(); for (const d of document.querySelectorAll('dialog[open]')) d.close()`);
          await js(`(async () => {
            const state = (await window.api.getState()).data;
            state.config.ui.theme = ${JSON.stringify(theme)};
            window.pushState?.(state);
            document.getElementById('workspaceSettings')?.click();
          })()`);
          await until('document.querySelector(".app").dataset.screen === "settings"', 'Settings view');
          await js(`document.querySelector('#tabs [data-tab="network-vnc"]')?.click()`);
          await until('document.querySelector("[data-panel=network-vnc]")?.classList.contains("is-active")', 'Network & remote access page');
          await sleep(150);
          await capture(`network-vnc-${width}-${theme}-${language}`);
          console.log(`Network & remote access atlas ${width}/${theme}/${language}`);
        } finally { win.destroy(); win = undefined; }
      }
      return;
    }
    // Synthetic Lot 5 Agents/Insight atlas. One window per variant isolates Settings
    // navigation state; no live app profile, browser bridge or production API is used.
    if (process.env.ATLAS_LOT5_EDITH === '1') {
      app.on('window-all-closed', () => undefined);
      const pages = ['settings', 'agents-goal', 'agents-models', 'agents-workers',
        'agents-tools', 'agents-browser', 'usage', 'activity'];
      for (const width of widths) for (const language of languages) for (const theme of themes) {
        win = new BrowserWindow({ show: false, width, height,
          webPreferences: { sandbox: true, backgroundThrottling: false, zoomFactor: 1 } });
        try {
          await win.loadURL(`${server.resolvedUrls.local[0]}fixture.html?atlas=1&lang=${encodeURIComponent(language)}`);
          await until('window.ready && document.querySelector(".app")', 'synthetic Settings renderer');
          await sleep(600);
          await js(`document.getElementById('whatsNewDone')?.click(); for (const d of document.querySelectorAll('dialog[open]')) d.close()`);
          await js(`(async () => {
            const state = (await window.api.getState()).data;
            state.config.ui.theme = ${JSON.stringify(theme)};
            window.pushState?.(state);
            document.getElementById('workspaceSettings')?.click();
          })()`);
          await until('document.querySelector(".app").dataset.screen === "settings"', 'Settings view');
          for (const page of pages) {
            await js(`document.querySelector('#tabs [data-tab="${page}"]')?.click()`);
            await sleep(150);
            const screen = await js('document.querySelector(".app").dataset.screen');
            if (screen !== 'settings' && screen !== 'chat') throw new Error(`Unexpected Settings screen ${page}: ${screen}`);
            await capture(`lot5-${page}-${width}-${theme}-${language}`);
          }
          console.log(`Lot5 atlas ${width}/${theme}/${language}: ${pages.length} pages`);
        } finally { win.destroy(); win = undefined; }
      }
    }
    // Lot 3: independently capture all Company surfaces and its real settings modal.
    // Every variant gets a fresh synthetic window to avoid inherited renderer state.
    if (process.env.ATLAS_COMPANY_ONLY === '1') {
      // Keep the fixture server alive when the last synthetic window is destroyed.
      app.on('window-all-closed', () => undefined);
      for (const width of widths) for (const language of languages) for (const theme of themes) {
        win = new BrowserWindow({ show: false, width, height,
          webPreferences: { sandbox: true, backgroundThrottling: false, zoomFactor: 1 } });
        try {
          await win.loadURL(`${server.resolvedUrls.local[0]}fixture.html?atlas=1&lang=${encodeURIComponent(language)}`);
          await until('window.ready && document.querySelector(".app")', 'synthetic Company renderer');
          await sleep(600);
          await js(`document.getElementById('whatsNewDone')?.click(); for(const d of document.querySelectorAll('dialog[open]')) d.close();`);
          await js(`(async () => {
            const {demoCompany}=await import('/@fs${root}/src/shared/company.ts');
            window.api.company=async()=>({ok:true,data:demoCompany()});
            window.api.companyObserve=async()=>({ok:false,error:'synthetic atlas'});
            window.api.companyResumeSeatOffers=async()=>({ok:true,data:[]});
            window.api.companyStaleRescueOffers=async()=>({ok:true,data:[]});
            window.api.companyMigratedArchiveOffers=async()=>({ok:true,data:[]});
            const state=(await window.api.getState()).data;
            state.config.ui.theme=${JSON.stringify(theme)};
            window.pushState?.(state);
            document.getElementById('sidebarCompany')?.click();
          })()`);
          await until('document.querySelector(".app").dataset.screen === "library"', 'Company screen');
          for (const view of ['board', 'office', 'rpg']) {
            const id = view === 'board' ? 'companyBoardTab' : view === 'office' ? 'companyOfficeTab' : 'companyRpgTab';
            await js(`document.getElementById(${JSON.stringify(id)})?.click()`);
            await sleep(100);
            await capture(`company-${view}-${width}-${theme}-${language}`);
          }
          await js(`document.getElementById('companySettings')?.click()`);
          await until('document.getElementById("companyDialog")?.open', 'Company settings modal');
          await capture(`company-settings-modal-${width}-${theme}-${language}`);
          await js(`document.getElementById('companyClose')?.click()`);
          console.log(`Company atlas ${width}/${theme}/${language}: done`);
        } finally { win.destroy(); win = undefined; }
      }
    }
    for (const width of process.env.ATLAS_COMPANY_ONLY === '1' || process.env.ATLAS_LOT5_EDITH === '1' || process.env.ATLAS_R2_SETTINGS_ONLY === '1' ? [] : widths) {
      win = new BrowserWindow({ show: false, width, height,
        webPreferences: { sandbox: true, backgroundThrottling: false, zoomFactor: 1 } });
      win.webContents.on('console-message', event => { if (event.level === 'error') console.error('renderer:', event.message); });
      console.log(`Atlas ${width}: loading renderer`);
      const initialLanguage = languages[0];
      await win.loadURL(`${server.resolvedUrls.local[0]}fixture.html?atlas=1&lang=${encodeURIComponent(initialLanguage)}`);
      await until('window.ready && document.querySelector(".app")', 'renderer ready');
      await sleep(750); // What's New opens after the settled first paint.
      await js(`document.getElementById('whatsNewDone')?.click(); for (const dialog of document.querySelectorAll('dialog[open]')) dialog.close()`);
      for (const language of languages) {
        if (language !== initialLanguage) {
          console.log(`Atlas ${width}/${language}: switching language`);
          await js(`document.getElementById('workspaceSettings')?.click()`);
          await until('document.querySelector(".app").dataset.screen === "settings"', 'settings for language change');
          await js(`document.querySelector('#tabs [data-tab="general"]')?.click()`);
          await until('Boolean(document.getElementById("uiLanguage"))', 'language selector');
          await js(`const select=document.getElementById('uiLanguage'); select.value=${JSON.stringify(language)}; select.dispatchEvent(new Event('change',{bubbles:true}))`);
          await js(`document.querySelector('.sess')?.click()`);
          await until('document.querySelector(".app").dataset.screen === "chat"', 'chat screen after language change');
        }
        for (const theme of themes) {
        console.log(`Atlas ${width}/${theme}/${language}: capture`);
        if (theme !== themes[0]) {
          await js(`document.querySelector('.sess')?.click()`);
          await until('document.querySelector(".app").dataset.screen === "chat"', 'chat screen before theme change');
        }
        await js(`(async () => { const state=(await window.api.getState()).data; state.config.ui.theme=${JSON.stringify(theme)}; window.pushState?.(state); })()`);
        await settle();
        const suffix = `${width}-${theme}-${language}`;

        // Sidebar and New chat menu, including the temporary-chat affordance.
        await until('document.getElementById("newChat")?.getAttribute("aria-haspopup") === "menu"', 'synthetic terminal module status');
        await js(`document.getElementById('newChat')?.click()`);
        await until('Boolean(document.querySelector(".row-menu .row-menu-item[data-row-action=\\"new-chat-chatgpt\\"]"))', 'New chat menu items');
        const menuItems = await js(`Array.from(document.querySelectorAll('.row-menu-item')).map(item=>item.textContent.trim())`);
        if (!menuItems.includes('ChatGPT') || !menuItems.some(item => /Temporary chat|Chat temporário/i.test(item))) {
          throw new Error(`New chat menu is incomplete: ${JSON.stringify(menuItems)}`);
        }
        // The hidden Electron capture window pauses compositor animations at opacity 0.
        // Freeze only the synthetic atlas menu at its stable visible state.
        await js(`Object.assign(document.querySelector('.row-menu').style,{animation:'none',opacity:'1'})`);
        if (quick) {
          console.log('New chat menu DOM:', await js(`JSON.stringify({items:Array.from(document.querySelectorAll('.row-menu-item')).map(item=>item.textContent.trim()),rect:document.querySelector('.row-menu')?.getBoundingClientRect().toJSON(),display:getComputedStyle(document.querySelector('.row-menu')).display,visibility:getComputedStyle(document.querySelector('.row-menu')).visibility,opacity:getComputedStyle(document.querySelector('.row-menu')).opacity,z:getComputedStyle(document.querySelector('.row-menu')).zIndex,expanded:document.getElementById('newChat')?.getAttribute('aria-expanded')})`));
          await sleep(500);
          win.showInactive();
          await sleep(300);
          const file = `new-chat-menu-${suffix}.png`;
          fs.writeFileSync(path.join(output, file), (await win.webContents.capturePage(undefined, { stayHidden: true, stayAwake: true })).toPNG());
          win.hide();
          return;
        }
        win.showInactive();
        await sleep(150);
        await capture(`new-chat-menu-${suffix}`);
        win.hide();
        await js(`document.getElementById('newChat')?.click();`);
        // Synthetic renderer only: keep the menu specimen, then dismiss its overlay
        // before photographing Settings so page titles/first rows are visible.
        await js(`document.querySelectorAll('.row-menu').forEach(menu => menu.remove());`);
        await settle();
        await capture(`sidebar-chat-${suffix}`);
        await js(`import('/@fs${root}/src/renderer/ask-dialog.ts').then(({askConfirm}) => {
          window.__atlasModalResult = askConfirm('Shared modal specimen', 'Standard header, scrollable body and visible footer actions.');
        })`);
        await until('Boolean(document.querySelector("dialog.app-dialog[open]"))', 'shared modal specimen');
        await capture(`shared-modal-${suffix}`);
        // A native close event resolves asynchronously; do not await that application promise
        // through executeJavaScript (a hidden fixture window can leave it pending forever).
        await js(`document.querySelectorAll('dialog.app-dialog[open]').forEach(dialog => dialog.close()); delete window.__atlasModalResult;`);
        console.log(`Atlas ${suffix}: settings`);

        // Every Settings page in both app themes, widths and required languages.
        await js(`document.getElementById('workspaceSettings')?.click()`);
        await until('document.querySelector(".app").dataset.screen === "settings"', 'settings screen');
        const tabs = await js(`Array.from(document.querySelectorAll('#tabs [data-tab]')).map(b=>b.dataset.tab)`);
        for (const tab of tabs) {
          await js(`document.querySelector('#tabs [data-tab="${tab}"]')?.click()`);
          await sleep(80);
          await capture(`settings-${tab}-${suffix}`);
        }
        console.log(`Atlas ${suffix}: company`);

        // Company has a deterministic synthetic snapshot; no live company state is queried.
        await js(`(async () => { const {demoCompany}=await import('/@fs${root}/src/shared/company.ts');
          const snapshot=demoCompany(); window.api.company=async()=>({ok:true,data:snapshot});
          window.api.companyObserve=async()=>({ok:false,error:'synthetic atlas'});
          window.api.companyResumeSeatOffers=async()=>({ok:true,data:[]});
          window.api.companyStaleRescueOffers=async()=>({ok:true,data:[]});
          window.api.companyMigratedArchiveOffers=async()=>({ok:true,data:[]}); })()`);
        await js(`document.getElementById('sidebarCompany')?.click()`);
        await until('document.querySelector(".app").dataset.screen === "library"', 'company screen');
        await sleep(120);
        for (const view of ['board', 'office', 'rpg']) {
          const id = view === 'board' ? 'companyBoardTab' : view === 'office' ? 'companyOfficeTab' : 'companyRpgTab';
          await js(`document.getElementById(${JSON.stringify(id)})?.click()`);
          await sleep(80);
          await capture(`company-${view}-${suffix}`);
        }
        await js(`document.getElementById('companyNewRequest')?.click()`);
        await sleep(100);
        if (await js(`Boolean(document.querySelector('dialog[open], [role="dialog"]'))`)) {
          await capture(`company-request-modal-${suffix}`);
          await js(`for (const dialog of document.querySelectorAll('dialog[open]')) dialog.close(); document.querySelector('[role="dialog"]')?.remove()`);
        }

        // The browser extension popup gets the same synthetic app state in a small isolated window.
        const folder = language === 'pt-BR' ? 'pt_BR' : language;
        const catalogPath = path.join(root, 'extension', '_locales', folder, 'messages.json');
        const catalog = fs.existsSync(catalogPath) ? JSON.parse(fs.readFileSync(catalogPath, 'utf8')) : {};
        const tokens = Object.fromEntries(['--page','--card','--ink','--soft','--faint','--line','--edge','--hover','--track','--accent','--accent-wash','--accent-fill','--on-accent','--knob-off','--knob-on','--green','--green-wash','--red','--red-wash']
          .map((key, i) => [key, (theme === 'dark' ? ['#171923','#242735','#f4f4f5','#c6c9d5','#8f94a3','#343746','#45495a','#303443','#343746','#76a9fa','#23314a','#77aafc','#111827','#424757','#6ba1f7','#4ade80','#133326','#f87171','#381c23'] : ['#f8fafc','#ffffff','#202432','#555d70','#7b8292','#d9dce5','#c7ccd8','#eef1f7','#d9dce5','#2563eb','#e7efff','#2563eb','#ffffff','#d1d5db','#2563eb','#16a34a','#eaf8ef','#dc2626','#fef0f0'])[i]]));
        const appearance = { theme, light: tokens, dark: tokens };
        const status = { connected: true, paired: true, compatible: true, appVersion: '2.1.55.2', extensionVersion: '2.1.55.2', extensionProtocol: 15, appProtocol: 15, port: 8765, selectedSlot: 1, embedded: false, accessory: false, appAppearance: appearance };
        const tabStatus = { isChat: true, conversationId: 'synthetic-chat', recorder: true, tab: 4, epoch: 0, bound: true, pending: 0, pendingAll: 0,
          page: { events: 12, calls: 1, requestId: 'synthetic-request', session: 'synthetic-session', recorderVersion: 22, runId: 'synthetic-run', generating: false,
            trace: [{ tool: 'read', requestId: 'synthetic-request', read: true, sent: true, confirmed: true, app: 'request_id' }], sends: 2, failures: 0, total: 12 } };
        const preload = path.join(output, `popup-preload-${language}-${theme}.cjs`);
        fs.writeFileSync(preload, `const {contextBridge}=require('electron');\nconst status=${JSON.stringify(status)};\nconst tab=${JSON.stringify(tabStatus)};\nconst catalog=${JSON.stringify(catalog)};\nconst values={appLanguage:${JSON.stringify(language)},renderStreamEnabled:true,showStreamTimes:false,appAppearance:${JSON.stringify(appearance)}};\ncontextBridge.exposeInMainWorld('chrome',{storage:{local:{get:async keys=>{if(typeof keys==='string')return {[keys]:values[keys]};const list=Array.isArray(keys)?keys:keys==null?Object.keys(values):[keys];return Object.fromEntries(list.filter(k=>k in values).map(k=>[k,values[k]]));},set:async patch=>Object.assign(values,patch)},onChanged:{addListener:()=>{}}},runtime:{getURL:p=>'file://${root}/extension/'+p,sendMessage:async m=>m.type==='status'?status:m.type==='tabStatus'?tab:m.type==='i18n_catalog'?{ok:true,language:${JSON.stringify(language)},messages:catalog}:({ok:true})},i18n:{getMessage:()=>'',getUILanguage:()=>${JSON.stringify(language)}},permissions:{request:async()=>false}});`);
        const popup = new BrowserWindow({ show: false, width: 420, height: 900, webPreferences: { preload, contextIsolation: true, sandbox: true } });
        try {
          await popup.loadFile(path.join(root, 'extension', 'popup.html'));
          await sleep(120);
          const popupHeight = Math.min(1200, await popup.webContents.executeJavaScript('Math.ceil(document.querySelector(".shell").getBoundingClientRect().height)'));
          popup.setSize(420, popupHeight);
          files.push(`extension-popup-${suffix}.png`);
          fs.writeFileSync(path.join(output, `extension-popup-${suffix}.png`), (await popup.webContents.capturePage(undefined, { stayHidden: true, stayAwake: true })).toPNG());
        } finally { popup.destroy(); }
        console.log(`Atlas ${suffix}: done`);
      }
    }
    win.destroy();
    win = undefined;
    }

    const galleryFiles = fs.readdirSync(output).filter(file => file.endsWith('.png')).sort();
    const gallery = `<!doctype html><meta charset="utf-8"><title>Chat Marks UI atlas</title>
      <style>body{font:14px system-ui;background:#171923;color:#eee;margin:24px}h1{font-size:24px}main{display:grid;grid-template-columns:repeat(auto-fill,minmax(420px,1fr));gap:18px}figure{margin:0;background:#242735;padding:10px;border-radius:12px}img{display:block;width:100%;height:auto}figcaption{padding:8px 2px;color:#c6c9d5}</style>
      <h1>Chat Marks UI atlas — ${path.basename(output)}</h1><p>Synthetic renderer data only. ${galleryFiles.length} captures.</p><main>
      ${galleryFiles.map(file => `<figure><a href="${file}"><img loading="lazy" src="${file}"></a><figcaption>${file}</figcaption></figure>`).join('\n')}
      </main>`;
    fs.writeFileSync(path.join(output, 'index.html'), gallery);
    console.log(`Captured ${files.length} PNGs and ${path.join(output, 'index.html')}`);
  } catch (error) {
    console.error(error);
    process.exitCode = 1;
  } finally {
    win?.destroy();
    await server.close();
    app.quit();
  }
}).catch(error => { console.error(error); app.exit(1); });
