// Ktv pour Windows : fenêtre principale (Electron).
const { app, BrowserWindow, ipcMain, session, shell, Menu } = require('electron');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
let autoUpdater = null;
try { ({ autoUpdater } = require('electron-updater')); } catch (e) {}

// Identité unique pour les serveurs IPTV : la même pour la liste et la vidéo,
// comme sur Android (un même compte vu avec deux applis différentes peut être bloqué).
const IPTV_UA = 'IPTVSmartersPlayer';
const PANEL_HOST = 'kingtvquebec.ca';

if (!app.requestSingleInstanceLock()) app.quit();

function deviceId() {
  const f = path.join(app.getPath('userData'), 'device.json');
  try {
    const j = JSON.parse(fs.readFileSync(f, 'utf8'));
    if (j && /^[a-f0-9]{32}$/.test(j.id)) return j.id;
  } catch (e) {}
  const id = crypto.randomBytes(16).toString('hex');
  try {
    fs.mkdirSync(path.dirname(f), { recursive: true });
    fs.writeFileSync(f, JSON.stringify({ id }));
  } catch (e) {}
  return id;
}

let win = null;
function createWindow() {
  win = new BrowserWindow({
    width: 1360,
    height: 820,
    minWidth: 960,
    minHeight: 600,
    backgroundColor: '#070a12',
    title: 'Ktv',
    icon: path.join(__dirname, 'renderer', 'icon.png'),
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      // les serveurs IPTV ne permettent pas les requêtes d'une page web (CORS)
      webSecurity: false,
      backgroundThrottling: false,
    },
  });
  Menu.setApplicationMenu(null);
  win.loadFile(path.join(__dirname, 'renderer', 'index.html'));
  // liens externes (site, courriel) : navigateur de l'ordinateur
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (/^(https?:|mailto:)/i.test(url)) shell.openExternal(url);
    return { action: 'deny' };
  });
  win.webContents.on('will-navigate', (e, url) => {
    if (!url.startsWith('file:')) {
      e.preventDefault();
      if (/^(https?:|mailto:)/i.test(url)) shell.openExternal(url);
    }
  });
  win.on('enter-full-screen', () => win.webContents.send('fullscreen', true));
  win.on('leave-full-screen', () => win.webContents.send('fullscreen', false));
}

app.on('second-instance', () => {
  if (win) {
    if (win.isMinimized()) win.restore();
    win.focus();
  }
});

app.whenReady().then(() => {
  const ses = session.defaultSession;
  ses.webRequest.onBeforeSendHeaders((details, cb) => {
    const h = details.requestHeaders;
    let host = '';
    try { host = new URL(details.url).hostname; } catch (e) {}
    if (/^https?:/i.test(details.url) && !host.endsWith(PANEL_HOST)) {
      h['User-Agent'] = IPTV_UA;
      delete h['Origin'];
      delete h['Referer'];
      delete h['Sec-Fetch-Site'];
      delete h['Sec-Fetch-Mode'];
      delete h['Sec-Fetch-Dest'];
    }
    cb({ requestHeaders: h });
  });
  const id = deviceId();
  ipcMain.on('ktv:info', e => {
    e.returnValue = { deviceId: id, version: app.getVersion(), os: process.getSystemVersion ? process.getSystemVersion() : '' };
  });
  ipcMain.on('ktv:fullscreen', (e, on) => {
    if (win) win.setFullScreen(typeof on === 'boolean' ? on : !win.isFullScreen());
  });
  createWindow();
  setupUpdates();
});

// ---------- Mises à jour automatiques ----------
// Ktv vérifie au démarrage puis toutes les 4 heures. La nouvelle version se télécharge
// en arrière-plan ; elle s'installe quand on clique « Redémarrer » ou à la fermeture de Ktv.
function setupUpdates() {
  if (!autoUpdater || !app.isPackaged) return;
  autoUpdater.autoDownload = true;
  // Ktv n'est pas signé : l'installation silencieuse de electron-updater peut être
  // refusée par Windows. On lance plutôt l'installateur téléchargé, comme un double-clic,
  // avec sa fenêtre normale, puis on ferme Ktv.
  autoUpdater.autoInstallOnAppQuit = false;
  let file = null;
  const send = (k, v) => win && win.webContents.send('update', { state: k, version: v });
  autoUpdater.on('update-available', i => send('downloading', i && i.version));
  autoUpdater.on('update-not-available', () => send('none'));
  autoUpdater.on('update-downloaded', i => {
    file = i && i.downloadedFile;
    send('ready', i && i.version);
  });
  autoUpdater.on('error', () => send('error'));
  const check = () => autoUpdater.checkForUpdates().catch(() => {});
  setTimeout(check, 8000);
  setInterval(check, 4 * 60 * 60 * 1000);
  ipcMain.on('ktv:checkUpdate', check);
  ipcMain.on('ktv:installUpdate', async () => {
    if (!file) return check();
    const err = await shell.openPath(file);
    if (err) {
      // dernier recours : la méthode normale d'electron-updater
      autoUpdater.quitAndInstall(false, true);
      return;
    }
    setTimeout(() => app.quit(), 800);
  });
}
