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
const LANGS = { fre: 'Français', fra: 'Français', fr: 'Français', eng: 'Anglais', en: 'Anglais', spa: 'Espagnol', es: 'Espagnol', ita: 'Italien', ger: 'Allemand', deu: 'Allemand', por: 'Portugais', ara: 'Arabe', jpn: 'Japonais', kor: 'Coréen', chi: 'Chinois', zho: 'Chinois', rus: 'Russe', und: '' };
function probe(url) {
  return new Promise(resolve => {
    if (!ffmpegPath) return resolve({ ok: false });
    const p = spawn(ffmpegPath, ['-hide_banner', '-user_agent', IPTV_UA, '-i', url], { windowsHide: true });
    let err = '';
    p.stderr.on('data', d => { err += d; if (err.length > 300000) p.kill(); });
    const t = setTimeout(() => p.kill(), 20000);
    p.on('close', () => {
      clearTimeout(t);
      const lines = err.split(/\r?\n/);
      const audio = [], subs = [];
      let video = '', last = null;
      for (const l of lines) {
        const m = l.match(/Stream #\d+:\d+(?:\[\w+\])?(?:\((\w+)\))?: (Video|Audio|Subtitle): (\w+)/);
        if (m) {
          const lang = m[1] || '';
          const item = { lang, name: LANGS[lang] !== undefined ? LANGS[lang] : lang, codec: m[3], title: '' };
          if (m[2] === 'Video') { if (!video) video = m[3]; last = null; }
          else if (m[2] === 'Audio') { item.index = audio.length; audio.push(item); last = item; }
          else { item.index = subs.length; subs.push(item); last = item; }
          continue;
        }
        const tm = l.match(/^\s+title\s+:\s+(.+)$/);
        if (tm && last && !last.title) last.title = tm[1].trim().slice(0, 60);
        if (/^\s*Stream #|^Output|^Input/.test(l)) last = null;
      }
      const d = err.match(/Duration: (\d+):(\d+):(\d+(?:\.\d+)?)/);
      const dur = d ? Number(d[1]) * 3600 + Number(d[2]) * 60 + Number(d[3]) : 0;
      const fmt = (err.match(/Input #0, ([\w,]+)/) || [])[1] || '';
      resolve({ ok: !!(video || audio.length), video, audio: audio[0] ? audio[0].codec : '', audios: audio, subs, duration: dur, format: fmt });
    });
  });
}
// échappement d'un nom de fichier pour le filtre « subtitles » (deux niveaux : option, puis graphe)
function filterPath(s) {
  const l1 = s.replace(/[\\':]/g, m => '\\' + m);
  return l1.replace(/[\\'\[\],;]/g, m => '\\' + m);
}
const IMAGE_SUBS = /pgs|dvd_sub|dvb_sub|xsub|vobsub/i;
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
      if (u.pathname !== '/play.ts' || !ffmpegPath) { res.writeHead(404); return res.end(); }
      const t = Math.max(0, Number(u.searchParams.get('t')) || 0);
      const aIdx = Math.max(0, Number(u.searchParams.get('a')) || 0);
      const sIdx = u.searchParams.get('s');
      const sCodec = u.searchParams.get('sc') || '';
      const burn = sIdx !== null && sIdx !== '' && sIdx !== '-1';
      const copyVideo = u.searchParams.get('v') !== 'x264' && !burn;
      const args = ['-hide_banner', '-loglevel', 'error', '-user_agent', IPTV_UA, '-reconnect', '1', '-reconnect_streamed', '1', '-reconnect_delay_max', '5', '-fflags', '+genpts'];
      if (t > 0) args.push('-ss', String(t));
      args.push('-i', src);
      if (burn && IMAGE_SUBS.test(sCodec)) {
        args.push('-filter_complex', `[0:v:0][0:s:${Number(sIdx)}]overlay[v]`, '-map', '[v]');
      } else {
        args.push('-map', '0:v:0?');
        if (burn) {
          // sous-titres texte : on remet l'heure du film le temps de les dessiner, pour qu'ils tombent au bon moment
          args.push('-vf', `setpts=PTS+${t}/TB,subtitles=${filterPath(src)}:si=${Number(sIdx)},setpts=PTS-STARTPTS`);
        }
      }
      args.push('-map', `0:a:${aIdx}?`, '-sn', '-dn');
      if (copyVideo) args.push('-c:v', 'copy');
      else args.push('-c:v', 'libx264', '-preset', 'veryfast', '-tune', 'zerolatency', '-crf', '23', '-pix_fmt', 'yuv420p');
      args.push('-c:a', 'aac', '-b:a', '192k', '-ac', '2', '-af', 'aresample=async=1000', '-f', 'mpegts', '-muxdelay', '0', 'pipe:1');
      const p = spawn(ffmpegPath, args, { windowsHide: true });
      res.writeHead(200, { 'Content-Type': 'video/mp2t', 'Access-Control-Allow-Origin': '*', 'Cache-Control': 'no-store' });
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
