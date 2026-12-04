// Ktv pour Windows : fenêtre principale (Electron).
const { app, BrowserWindow, ipcMain, session, shell, Menu } = require('electron');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const http = require('http');
const https = require('https');
const os = require('os');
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

// ---------- Dernier plantage ----------
const crashFile = () => path.join(app.getPath('userData'), 'last-crash.json');
function noteCrash(what) {
  try { fs.writeFileSync(crashFile(), JSON.stringify({ when: new Date().toISOString(), what: String(what || '').slice(0, 2000), version: app.getVersion() })); } catch (e) {}
}
process.on('uncaughtException', e => noteCrash('Erreur interne : ' + ((e && e.stack) || e)));
app.on('render-process-gone', (_e, wc, d) => {
  noteCrash(`La fenêtre de Ktv s’est fermée de force (${d.reason}, code ${d.exitCode}).`);
  if (d.reason !== 'clean-exit' && wc && !wc.isDestroyed()) setTimeout(() => { try { wc.reload(); } catch (e) {} }, 500);
});
app.on('child-process-gone', (_e, d) => {
  if (d.reason !== 'clean-exit' && d.reason !== 'killed') noteCrash(`Le processus ${d.type} de Ktv s’est arrêté (${d.reason}, code ${d.exitCode}).`);
});
app.on('before-quit', () => { for (const t of taps.values()) closeTap(t); });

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
  ipcMain.on('ktv:lastCrash', e => { try { e.returnValue = JSON.parse(fs.readFileSync(crashFile(), 'utf8')); } catch (err) { e.returnValue = null; } });
  ipcMain.on('ktv:clearCrash', () => { try { fs.unlinkSync(crashFile()); } catch (e) {} });
  ipcMain.on('ktv:noteCrash', (_e, what) => noteCrash(what));
  ipcMain.handle('ktv:recs', () => listRecs());
  ipcMain.handle('ktv:delRec', async (_e, f) => {
    if (!inRecDir(f) || [...taps.values()].some(t => t.recFile === f)) return false;
    try { await shell.trashItem(f); return true; } catch (e) { try { fs.unlinkSync(f); return true; } catch (e2) { return false; } }
  });
  ipcMain.on('ktv:openRecs', () => shell.openPath(recDir()));
  cleanTemp();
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
    const p = spawn(ffmpegPath, ['-hide_banner', ...(/^https?:/i.test(url) ? ['-user_agent', IPTV_UA] : []), '-i', url], { windowsHide: true });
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

// ---------- Direct : pause (différé) et enregistrements ----------
// Une seule connexion au fournisseur : quand on met le direct sur pause ou qu'on enregistre,
// Ktv garde le flux dans des fichiers et le lecteur relit ces fichiers (au rythme réel).
// La mémoire est coupée en morceaux de 5 minutes ; on garde la dernière heure, pas plus,
// pour pouvoir reculer sans remplir le disque.
const SHIFT_KEEP = 3600; // secondes gardées pour reculer
const SHIFT_SEG = 300; // durée d'un morceau
const taps = new Map();
function recDir() { const d = path.join(app.getPath('videos'), 'Ktv'); try { fs.mkdirSync(d, { recursive: true }); } catch (e) {} return d; }
function inRecDir(f) { try { const r = path.resolve(String(f || '')); return r.toLowerCase().startsWith(recDir().toLowerCase() + path.sep.toLowerCase()) && /\.ts$/i.test(r); } catch (e) { return false; } }
function cleanTemp() {
  try { for (const f of fs.readdirSync(os.tmpdir())) if (/^ktv-shift-[\w-]+\.ts$/.test(f)) fs.unlink(path.join(os.tmpdir(), f), () => {}); } catch (e) {}
}
function safeName(s) { return String(s || 'Chaîne').replace(/[<>:"/\\|?*\x00-\x1f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 60) || 'Chaîne'; }
function stamp() { const d = new Date(), p = n => String(n).padStart(2, '0'); return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}h${p(d.getMinutes())}`; }
function listRecs() {
  const d = recDir();
  let out = [];
  try {
    out = fs.readdirSync(d).filter(f => /\.ts$/i.test(f)).map(f => {
      const file = path.join(d, f);
      const st = fs.statSync(file);
      return { name: f.replace(/\.ts$/i, ''), file, size: st.size, when: st.mtimeMs, busy: [...taps.values()].some(t => t.recFile === file) };
    });
  } catch (e) {}
  return out.sort((a, b) => b.when - a.when);
}
function openUrl(url, holder, cb, hops = 0) {
  if (holder.closed) return;
  const mod = /^https:/i.test(url) ? https : http;
  let r;
  try {
    r = mod.get(url, { headers: { 'User-Agent': IPTV_UA, Accept: '*/*' } }, res => {
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location && hops < 6) {
        res.resume();
        return openUrl(new URL(res.headers.location, url).toString(), holder, cb, hops + 1);
      }
      cb(null, res);
    });
  } catch (e) { return cb(e); }
  holder.req = r;
  r.setTimeout(20000, () => r.destroy(new Error('timeout')));
  r.on('error', e => cb(e));
}
// premier paquet TS valide (0x47 tous les 188 octets)
function syncIn(buf) {
  for (let k = 0; k < Math.min(188, buf.length); k++) if (buf[k] === 0x47 && (k + 188 >= buf.length || buf[k + 188] === 0x47)) return k;
  return 0;
}
function startRec(t, name) {
  let file = path.join(recDir(), `${safeName(name || t.name)} ${stamp()}.ts`);
  for (let n = 2; fs.existsSync(file); n++) file = file.replace(/( \(\d+\))?\.ts$/i, ` (${n}).ts`);
  t.recFile = file;
  t.recOut = fs.createWriteStream(file);
  t.recOut.on('error', () => {});
  t.recSynced = false;
}
function stopRec(t) {
  if (!t.recOut) return null;
  const f = t.recFile;
  t.recOut.end();
  t.recOut = null;
  t.recFile = null;
  return f;
}
function closeTap(t) {
  if (t.closed) return;
  t.closed = true;
  clearInterval(t.timer);
  try { if (t.req) t.req.destroy(); } catch (e) {}
  stopRec(t);
  t.out.end(() => t.tryDelete());
  taps.delete(t.id);
}
// nouveau morceau de mémoire, qui commence à l'octet « start » du flux
function newSeg(t) {
  const seg = { file: path.join(os.tmpdir(), `ktv-shift-${t.id}-${t.segs.length + t.dropped}.ts`), start: t.bytes, at: (Date.now() - t.t0) / 1000 };
  if (t.out) t.out.end();
  t.out = fs.createWriteStream(seg.file);
  t.out.on('error', e => { t.error = 'Disque : ' + e.message; closeTap(t); });
  t.segs.push(seg);
}
// on oublie les morceaux trop vieux (plus d'une heure)
function dropOld(t) {
  const now = (Date.now() - t.t0) / 1000;
  while (t.segs.length > 1 && t.segs[1].at < now - SHIFT_KEEP) {
    const old = t.segs.shift();
    t.dropped++;
    fs.unlink(old.file, () => {});
    t.base = t.segs[0].start;
    t.minAt = t.segs[0].at;
    while (t.index.length > 2 && t.index[1][0] <= t.minAt) t.index.shift();
  }
}
function tapStart(url, name, rec) {
  const id = crypto.randomBytes(6).toString('hex');
  const t = { id, url, name, segs: [], dropped: 0, base: 0, minAt: 0, out: null, bytes: 0, t0: Date.now(), index: [[0, 0]], view: true, closed: false, error: '', readers: 0, fails: 0, req: null, recOut: null, recFile: null };
  newSeg(t);
  t.tryDelete = () => { if (t.closed && t.readers <= 0) for (const s of t.segs) fs.unlink(s.file, () => {}); };
  t.timer = setInterval(() => {
    const now = (Date.now() - t.t0) / 1000;
    t.index.push([now, t.bytes]);
    if (now - t.segs[t.segs.length - 1].at >= SHIFT_SEG) newSeg(t);
    dropOld(t);
  }, 1000);
  let synced = false;
  const connect = () => openUrl(url, t, (err, res) => {
    if (t.closed) { if (res) res.destroy(); return; }
    if (err || res.statusCode !== 200) {
      if (res) res.resume();
      if (++t.fails > 40) { t.error = err ? err.message : 'HTTP ' + res.statusCode; return closeTap(t); }
      return setTimeout(connect, 1500);
    }
    res.on('data', chunk => {
      if (t.closed) return;
      if (!synced) { synced = true; chunk = chunk.subarray(syncIn(chunk)); }
      t.fails = 0;
      t.out.write(chunk);
      if (t.recOut) {
        if (!t.recSynced) { t.recSynced = true; chunk = chunk.subarray(syncIn(chunk)); }
        t.recOut.write(chunk);
      }
      t.bytes += chunk.length;
    });
    // le direct a coupé : on se reconnecte
    res.on('end', () => { if (!t.closed) setTimeout(connect, 800); });
    res.on('error', () => {});
  });
  connect();
  if (rec) startRec(t, name);
  taps.set(id, t);
  return t;
}
function byteAt(t, sec) {
  const ix = t.index;
  if (sec <= t.minAt) return t.base;
  const last = ix[ix.length - 1];
  if (sec >= last[0]) return t.bytes;
  let lo = 0, hi = ix.length - 1;
  while (hi - lo > 1) { const m = (lo + hi) >> 1; if (ix[m][0] <= sec) lo = m; else hi = m; }
  const [s0, b0] = ix[lo], [s1, b1] = ix[hi];
  return Math.floor(b0 + ((b1 - b0) * (sec - s0)) / Math.max(0.001, s1 - s0));
}
// relit la mémoire à partir de « at » secondes, au rythme où elle a été reçue
function serveShift(t, at, req, res) {
  res.writeHead(200, { 'Content-Type': 'video/mp2t', 'Access-Control-Allow-Origin': '*', 'Cache-Control': 'no-store' });
  let fd = null, fdFile = null, closed = false;
  t.readers++;
  const closeFd = () => { if (fd !== null) { try { fs.closeSync(fd); } catch (e) {} } fd = null; fdFile = null; };
  const done = () => {
    if (closed) return;
    closed = true;
    closeFd();
    t.readers--;
    t.tryDelete();
  };
  req.on('close', done);
  res.on('close', done);
  // le morceau qui contient l'octet « p » (ouvert au besoin)
  const segAt = p => {
    let k = t.segs.length - 1;
    while (k > 0 && t.segs[k].start > p) k--;
    const s = t.segs[k];
    if (fdFile !== s.file) {
      closeFd();
      try { fd = fs.openSync(s.file, 'r'); fdFile = s.file; } catch (e) { fd = null; }
    }
    return { s, end: k + 1 < t.segs.length ? t.segs[k + 1].start : Infinity };
  };
  at = Math.max(at, t.minAt);
  let pos = byteAt(t, at);
  try {
    const { s } = segAt(pos);
    const b = Buffer.alloc(188 * 3);
    const n = fs.readSync(fd, b, 0, b.length, pos - s.start);
    pos += syncIn(b.subarray(0, n));
  } catch (e) {}
  const t0 = Date.now();
  const buf = Buffer.alloc(512 * 1024);
  const pump = () => {
    if (closed) return;
    if (pos < t.base) pos = t.base; // ce bout de mémoire est déjà oublié : on saute au plus vieux qui reste
    const target = Math.min(t.bytes, byteAt(t, at + (Date.now() - t0) / 1000 + 3));
    if (target > pos) {
      const { s, end } = segAt(pos);
      if (fd === null) return setTimeout(pump, 200);
      fs.read(fd, buf, 0, Math.min(buf.length, target - pos, end - pos), pos - s.start, (err, n) => {
        if (closed) return;
        if (err || !n) return setTimeout(pump, 200);
        pos += n;
        if (res.write(Buffer.from(buf.subarray(0, n)))) setImmediate(pump);
        else res.once('drain', pump);
      });
    } else if (t.closed && pos >= t.bytes) { res.end(); done(); }
    else setTimeout(pump, 150);
  };
  pump();
}
function tapRoute(u, req, res) {
  const json = o => { res.writeHead(200, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' }); res.end(JSON.stringify(o)); };
  const q = u.searchParams;
  if (u.pathname === '/tap/start') {
    const url = q.get('u') || '';
    if (!/^https?:\/\//i.test(url)) return json({ ok: false, error: 'Adresse invalide' });
    const t = tapStart(url, q.get('name') || '', q.get('rec') === '1');
    return json({ ok: true, id: t.id, recFile: t.recFile });
  }
  const t = taps.get(q.get('id') || '');
  if (u.pathname === '/shift.ts') {
    if (!t) { res.writeHead(404); return res.end(); }
    return serveShift(t, Number(q.get('at')) || 0, req, res);
  }
  if (!t) return json({ ok: false, error: 'Terminé' });
  if (u.pathname === '/tap/info') return json({ ok: true, dur: (Date.now() - t.t0) / 1000, minAt: t.minAt, bytes: t.bytes, rec: !!t.recOut, recFile: t.recFile, error: t.error });
  if (u.pathname === '/tap/set') {
    let saved = null;
    if (q.has('view')) t.view = q.get('view') === '1';
    if (q.has('rec')) {
      if (q.get('rec') === '1' && !t.recOut) startRec(t, q.get('name'));
      else if (q.get('rec') !== '1') saved = stopRec(t);
    }
    const recFile = t.recFile;
    if (!t.view && !t.recOut) closeTap(t);
    return json({ ok: true, saved, recFile });
  }
  res.writeHead(404);
  res.end();
}
const IMAGE_SUBS = /pgs|dvd_sub|dvb_sub|xsub|vobsub/i;
function startMediaServer() {
  return new Promise((resolve, reject) => {
    const srv = http.createServer(async (req, res) => {
      const u = new URL(req.url, 'http://127.0.0.1');
      if (u.pathname.startsWith('/tap/') || u.pathname === '/shift.ts') return tapRoute(u, req, res);
      const src = u.searchParams.get('u') || '';
      const web = /^https?:\/\//i.test(src);
      if (!web && !inRecDir(src)) { res.writeHead(400); return res.end(); }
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
      const args = ['-hide_banner', '-loglevel', 'error', ...(web ? ['-user_agent', IPTV_UA, '-reconnect', '1', '-reconnect_streamed', '1', '-reconnect_delay_max', '5'] : []), '-fflags', '+genpts'];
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
