const { app, BrowserWindow, Tray, Menu, ipcMain, nativeImage, session, shell, powerSaveBlocker } = require('electron');
const path = require('path');

let win = null;
let playerWin = null;
let loginWin = null;
let tray = null;
let quitting = false;

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/150.0.0.0 Safari/537.36';

// --- Background farming hardening ---
// Games (CS2) and anti-cheat drivers (FACEIT AC) steal the GPU and can reset the
// D3D device, which freezes hardware video decoding in background windows —
// the stream stalls silently and drop time stops counting. Software rendering
// avoids the GPU/D3D conflict entirely, and the switches below stop Chromium
// from throttling/freezing timers and video in hidden windows.
app.disableHardwareAcceleration();
app.commandLine.appendSwitch('disable-background-timer-throttling');
app.commandLine.appendSwitch('disable-renderer-backgrounding');
app.commandLine.appendSwitch('disable-backgrounding-occluded-windows');
app.commandLine.appendSwitch('disable-features', 'CalculateNativeWinOcclusion,IntensiveWakeUpThrottling');
app.commandLine.appendSwitch('autoplay-policy', 'no-user-gesture-required');

async function kickCookies() {
  try {
    const s = session.fromPartition('persist:kick');
    return await s.cookies.get({ url: 'https://kick.com' });
  } catch (e) { return []; }
}

// Cloudflare blocks plain requests from the app process (403).
// Workaround (same as the desktop tool): fetch from INSIDE a real kick.com page,
// same-origin, with cookies — that always passes. Progress additionally needs
// the session token as a Bearer header.
async function fetchFromKickPage(url, withBearer) {
  let w = null, created = false;
  if (playerWin && !playerWin.isDestroyed()) w = playerWin;
  else if (loginWin && !loginWin.isDestroyed()) w = loginWin;
  if (!w) {
    w = new BrowserWindow({
      width: 300,
      height: 200,
      show: false,
      skipTaskbar: true,
      webPreferences: { partition: 'persist:kick' }
    });
    created = true;
  }
  try {
    const cur = w.webContents.getURL();
    if (created || !/^https:\/\/kick\.com/.test(cur)) {
      await w.loadURL('https://kick.com');
      await new Promise(r => setTimeout(r, 2500));
    }
    let auth = '{}';
    if (withBearer) {
      const cs = await kickCookies();
      const token = (cs.find(c => c.name === 'session_token') || {}).value || '';
      auth = JSON.stringify({ 'Accept': 'application/json', 'Authorization': 'Bearer ' + token });
    }
    const text = await w.webContents.executeJavaScript(
      "fetch(" + JSON.stringify(url) + ",{headers:" + auth + ",credentials:'include'}).then(function(r){return r.text()}).catch(function(e){return JSON.stringify({error:String(e)})})"
    );
    return JSON.parse(text);
  } finally {
    if (created) { try { w.destroy(); } catch (e) {} }
  }
}

function createUI() {
  win = new BrowserWindow({
    width: 920,
    height: 800,
    minWidth: 380,
    minHeight: 560,
    title: 'KickHarvest',
    autoHideMenuBar: true,
    backgroundColor: '#0d0f0c',
    icon: path.join(__dirname, 'icon.png'),
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      // Keep live checks / channel switching running when minimized to tray.
      backgroundThrottling: false
    }
  });
  win.loadFile(path.join(__dirname, 'index.html'));
  win.on('close', (e) => {
    if (!quitting) { e.preventDefault(); win.hide(); }
  });
}

const MUTE_JS = `(function(){
  if (window.__kickminerTimer) return;
  window.__kickminerTimer = setInterval(function(){
    var v = document.querySelector('video');
    if (v) {
      try { v.muted = true; v.volume = 0; } catch (e) {}
      try {
        v.style.opacity = '0';
        v.style.width = '1px';
        v.style.height = '1px';
        v.style.position = 'fixed';
        v.style.bottom = '0';
        v.style.right = '0';
        v.style.pointerEvents = 'none';
      } catch (e) {}
      if (v.paused) { try { v.play().catch(function(){}); } catch (e) {} }
    }
  }, 2000);
})();`;

// Some players pause when they think the page is hidden. The player window is
// technically visible (0 opacity), but force the flags anyway.
const VIS_JS = `(function(){
  try {
    Object.defineProperty(document,'hidden',{get:function(){return false},configurable:true});
    Object.defineProperty(document,'visibilityState',{get:function(){return 'visible'},configurable:true});
    Object.defineProperty(document,'webkitHidden',{get:function(){return false},configurable:true});
    document.hasFocus = function(){ return true; };
  } catch(e) {}
})();`;

let playerUrl = '';
let psb = null;
let watchdog = null;
let pw = { noVideoSince: 0, lastT: -1, lastMoveAt: 0 };

function playerAlive() { return !!playerWin && !playerWin.isDestroyed(); }

function keepAwake(on) {
  if (on) {
    if (psb === null) { try { psb = powerSaveBlocker.start('prevent-app-suspension'); } catch (e) { psb = null; } }
  } else if (psb !== null) {
    try { powerSaveBlocker.stop(psb); } catch (e) {}
    psb = null;
  }
}

// Every 15 s: make sure a video exists, is playing and its currentTime moves.
// If it does not (GPU starvation from CS2, anti-cheat interference, network
// hiccup), reload the stream — a silent stall otherwise means zero drops.
function startWatchdog() {
  if (watchdog) return;
  watchdog = setInterval(async () => {
    if (!playerUrl) return;
    if (!playerAlive()) { openPlayer(playerUrl); return; }
    let st = null;
    try {
      st = await playerWin.webContents.executeJavaScript(`(function(){
        var v = document.querySelector('video');
        if (!v) return {none:true};
        return {t:v.currentTime||0, paused:!!v.paused, err:(v.error&&v.error.code)||0};
      })();`);
    } catch (e) { st = null; }
    const now = Date.now();
    if (!st || st.none || st.err) {
      if (!pw.noVideoSince) pw.noVideoSince = now;
      if (now - pw.noVideoSince > 45000) recoverPlayer('no video');
      return;
    }
    pw.noVideoSince = 0;
    if (pw.lastT < 0) { pw.lastT = st.t; pw.lastMoveAt = now; }
    else if (st.t > pw.lastT + 0.05) { pw.lastT = st.t; pw.lastMoveAt = now; }
    if (st.paused) {
      try {
        await playerWin.webContents.executeJavaScript(
          "(function(){var v=document.querySelector('video');if(v){try{v.muted=true;v.volume=0}catch(e){}v.play().catch(function(){})}})();"
        );
      } catch (e) {}
    }
    if (now - pw.lastMoveAt > 90000) recoverPlayer('video frozen');
  }, 15000);
}

function recoverPlayer(reason) {
  console.log('PLAYER RECOVER:', reason);
  pw = { noVideoSince: 0, lastT: -1, lastMoveAt: Date.now() };
  if (!playerUrl) return;
  if (!playerAlive()) { openPlayer(playerUrl); return; }
  try {
    playerWin.webContents.executeJavaScript(
      "try { sessionStorage.setItem('stream_quality','160'); } catch(e) {}"
    ).catch(() => {});
    playerWin.loadURL(playerUrl);
  } catch (e) {}
}

function openPlayer(url) {
  url = String(url || '');
  if (!url) return;
  playerUrl = url;
  pw = { noVideoSince: 0, lastT: -1, lastMoveAt: Date.now() };
  keepAwake(true);
  startWatchdog();
  if (playerAlive()) {
    playerWin.loadURL(url);
    return;
  }
  playerWin = new BrowserWindow({
    width: 480,
    height: 270,
    show: false,
    frame: false,
    skipTaskbar: true,
    focusable: false,
    hasShadow: false,
    resizable: false,
    webPreferences: {
      partition: 'persist:kick',
      backgroundThrottling: false
    }
  });
  playerWin.webContents.setAudioMuted(true);
  // A hidden Chromium window reports visibilityState=hidden and pages pause
  // video/drop tracking. A visible but fully transparent, click-through window
  // keeps the page in the "foreground" state with zero visual footprint.
  playerWin.once('ready-to-show', () => {
    try {
      playerWin.setOpacity(0);
      playerWin.setIgnoreMouseEvents(true);
      playerWin.showInactive();
    } catch (e) {}
  });
  playerWin.webContents.on('dom-ready', () => {
    playerWin.webContents.executeJavaScript(VIS_JS).catch(() => {});
  });
  let first = true;
  playerWin.webContents.on('did-finish-load', () => {
    playerWin.webContents.executeJavaScript(VIS_JS).catch(() => {});
    playerWin.webContents.executeJavaScript(MUTE_JS).catch(() => {});
    if (first) {
      first = false;
      playerWin.webContents.executeJavaScript(
        "try { sessionStorage.setItem('stream_quality','160'); } catch(e) {}"
      ).then(() => {
        playerWin.webContents.reloadIgnoringCache();
      }).catch(() => {});
    }
  });
  playerWin.webContents.on('did-fail-load', (e, code, desc, failedUrl, isMain) => {
    if (!isMain || !playerUrl) return;
    setTimeout(() => { if (playerAlive()) playerWin.loadURL(playerUrl); }, 5000);
  });
  playerWin.webContents.on('render-process-gone', () => recoverPlayer('renderer gone'));
  playerWin.webContents.on('unresponsive', () => recoverPlayer('unresponsive'));
  playerWin.on('closed', () => { playerWin = null; });
  playerWin.loadURL(url);
}

function createTray() {
  try {
    const img = nativeImage.createFromPath(path.join(__dirname, 'icon.png'));
    tray = new Tray(img.resize({ width: 16, height: 16 }));
    tray.setToolTip('KickHarvest — pracuje w tle');
    tray.setContextMenu(Menu.buildFromTemplate([
      { label: 'Pokaż okno', click: () => { if (win) win.show(); } },
      { type: 'separator' },
      { label: 'Zakończ', click: () => { quitting = true; app.quit(); } }
    ]));
    tray.on('click', () => {
      if (win) { win.isVisible() ? win.hide() : win.show(); }
    });
  } catch (e) {
    tray = null;
  }
}

ipcMain.on('open-player', (e, url) => { openPlayer(String(url || '')); });
ipcMain.on('close-player', () => {
  playerUrl = '';
  if (watchdog) { clearInterval(watchdog); watchdog = null; }
  keepAwake(false);
  if (playerAlive()) playerWin.destroy();
  playerWin = null;
});
ipcMain.on('open-login', () => {
  if (loginWin && !loginWin.isDestroyed()) { loginWin.show(); return; }
  loginWin = new BrowserWindow({
    width: 880,
    height: 720,
    title: 'KickHarvest — logowanie',
    autoHideMenuBar: true,
    webPreferences: { partition: 'persist:kick' }
  });
  loginWin.loadURL('https://kick.com');
  loginWin.on('closed', () => {
    loginWin = null;
    if (win && !win.isDestroyed()) win.webContents.send('login-closed');
  });
});
ipcMain.on('open-drops', () => {
  shell.openExternal('https://kick.com/drops');
});
ipcMain.on('set-login-item', (e, val) => {
  try { app.setLoginItemSettings({ openAtLogin: !!val }); } catch (err) {}
});
ipcMain.handle('get-login-item', () => {
  try { return app.getLoginItemSettings().openAtLogin; } catch (err) { return false; }
});
ipcMain.on('tray-tooltip', (e, txt) => {
  if (tray) { try { tray.setToolTip('KickHarvest — ' + String(txt || '')); } catch (err) {} }
});
ipcMain.handle('get-drops', async () => {
  try {
    const campaigns = await fetchFromKickPage('https://web.kick.com/api/v1/drops/campaigns');
    let progress = null;
    let progressError = false;
    try {
      progress = await fetchFromKickPage('https://web.kick.com/api/v1/drops/progress', true);
    } catch (e) { progressError = true; }
    console.log('PROGRESS RAW:', JSON.stringify(progress).slice(0, 400));
    const cd = campaigns && Array.isArray(campaigns.data) ? campaigns.data : null;
    if (!cd) return { error: 'no_data' };
    const pd = progress && Array.isArray(progress.data) ? progress.data : [];
    if (!pd.length && progress && progress.data && !Array.isArray(progress.data)) progressError = true;
    return { campaigns: cd, progress: pd, progressError };
  } catch (e) {
    return { error: String(e) };
  }
});
ipcMain.handle('get-livestreams', async (e, categoryId) => {
  try {
    const j = await fetchFromKickPage('https://web.kick.com/api/v1/livestreams?limit=12&sort=viewer_count_desc&category_id=' + encodeURIComponent(String(categoryId || '')));
    const d = j && j.data;
    const arr = Array.isArray(d) ? d : (d && Array.isArray(d.livestreams) ? d.livestreams : []);
    return arr.map(s => {
      const ch = s.channel || {};
      return {
        slug: ch.slug || (ch.user && (ch.user.username || ch.user.slug)) || s.slug || '',
        title: s.session_title || '',
        viewer_count: s.viewer_count || 0
      };
    }).filter(s => s.slug);
  } catch (e) {
    return [];
  }
});

const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  // Another copy is already running — exit and let it show its window instead.
  app.quit();
} else {
  // Dev mode: share the packaged app's profile so the login session is the same.
  if (!app.isPackaged) {
    app.setPath('userData', 'C:/Users/gucio/AppData/Roaming/KickHarvest');
  }

  app.on('second-instance', () => {
    if (win) { win.show(); win.focus(); }
  });

  app.whenReady().then(() => {
    createUI();
    createTray();
  });

  app.on('window-all-closed', () => { /* keep running in tray */ });
  app.on('before-quit', () => { quitting = true; });
}
