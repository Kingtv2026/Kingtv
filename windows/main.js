// Ktv pour Windows : fenêtre principale (Electron).
const { app, BrowserWindow, ipcMain, session, shell, Menu } = require('electron');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const http = require('http');
const { spawn } = require('child_process');
let autoUpdater = null;
let ffmpegPath = null;
try { ffmpegPath = require('ffmpeg-static'); if (ffmpegPath) ffmpegPath = ffmpegPath.replace('app.asar', 'app.asar.unpacked'); } catch (e) {}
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
  startMediaServer().then(port => (mediaPort = port)).catch(() => {});
  ipcMain.on('ktv:mediaPort', e => { e.returnValue = mediaPort; });
  createWindow();
  setupUpdates();
});

// ---------- Conversion du son (ffmpeg) ----------
// Beaucoup de films ont un son Dolby (AC3, E-AC3, DTS) que le lecteur de Windows intégré
// à Ktv ne sait pas lire : on passe par ffmpeg, qui garde l'image telle quelle et convertit
// le son en AAC. Petit serveur sur l'ordinateur seulement (127.0.0.1).
let mediaPort = 0;
function probe(url) {
  return new Promise(resolve => {
    if (!ffmpegPath) return resolve({ ok: false });
    const p = spawn(ffmpegPath, ['-hide_banner', '-user_agent', IPTV_UA, '-i', url], { windowsHide: true });
    let err = '';
    p.stderr.on('data', d => { err += d; if (err.length > 200000) p.kill(); });
    const t = setTimeout(() => p.kill(), 20000);
    p.on('close', () => {
      clearTimeout(t);
      const v = (err.match(/Stream #[^\n]*Video: (\w+)/) || [])[1] || '';
      const a = (err.match(/Stream #[^\n]*Audio: (\w+)/) || [])[1] || '';
      const d = err.match(/Duration: (\d+):(\d+):(\d+(?:\.\d+)?)/);
      const dur = d ? Number(d[1]) * 3600 + Number(d[2]) * 60 + Number(d[3]) : 0;
      const fmt = (err.match(/Input #0, ([\w,]+)/) || [])[1] || '';
      resolve({ ok: !!(v || a), video: v, audio: a, duration: dur, format: fmt });
    });
  });
}
function startMediaServer() {
  return new Promise((resolve, reject) => {
    const srv = http.createServer(async (req, res) => {
      const u = new URL(req.url, 'http://127.0.0.1');
      const src = u.searchParams.get('u') || '';
      if (!/^https?:\/\//i.test(src)) { res.writeHead(400); return res.end(); }
      if (u.pathname === '/probe') {
        const info = await probe(src);
        res.writeHead(200, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' });
        return res.end(JSON.stringify(info));
      }
      if (u.pathname !== '/play' || !ffmpegPath) { res.writeHead(404); return res.end(); }
      const t = Math.max(0, Number(u.searchParams.get('t')) || 0);
      const copyVideo = u.searchParams.get('v') !== 'x264';
      const args = ['-hide_banner', '-loglevel', 'error', '-user_agent', IPTV_UA, '-reconnect', '1', '-reconnect_streamed', '1', '-reconnect_delay_max', '5'];
      if (t > 0) args.push('-ss', String(t));
      args.push('-i', src, '-map', '0:v:0?', '-map', '0:a:0?', '-sn', '-dn');
      if (copyVideo) args.push('-c:v', 'copy');
      else args.push('-c:v', 'libx264', '-preset', 'veryfast', '-crf', '22', '-pix_fmt', 'yuv420p');
      args.push('-c:a', 'aac', '-b:a', '192k', '-ac', '2', '-f', 'mp4', '-movflags', 'frag_keyframe+empty_moov+default_base_moof', 'pipe:1');
      const p = spawn(ffmpegPath, args, { windowsHide: true });
      res.writeHead(200, { 'Content-Type': 'video/mp4', 'Access-Control-Allow-Origin': '*', 'Cache-Control': 'no-store' });
      p.stdout.pipe(res);
      p.stderr.resume();
      const stop = () => { try { p.kill('SIGKILL'); } catch (e) {} };
      req.on('close', stop);
      res.on('close', stop);
      p.on('close', () => { try { res.end(); } catch (e) {} });
    });
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => resolve(srv.address().port));
  });
}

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
