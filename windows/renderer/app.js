// Ktv pour Windows : toute l'interface (licence, listes, direct, films, séries, lecteur).
const LICENSE_API = 'https://kingtvquebec.ca/panel/api.php';
const ACCOUNT_URL = 'https://kingtvquebec.ca/panel/compte.php';
const KTV = window.ktv || { deviceId: 'web-' + Math.random().toString(16).slice(2), version: 'dev', os: '', setFullscreen() {}, onFullscreen() {}, onUpdate() {}, checkUpdate() {}, installUpdate() {} };

// ---------- Petits outils ----------
const $app = document.getElementById('app');
function h(tag, attrs, ...kids) {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v === null || v === undefined || v === false) continue;
    if (k === 'class') e.className = v;
    else if (k === 'style' && typeof v === 'object') Object.assign(e.style, v);
    else if (k.startsWith('on') && typeof v === 'function') e.addEventListener(k.slice(2), v);
    else if (k === 'html') e.innerHTML = v;
    else e.setAttribute(k, v === true ? '' : v);
  }
  for (const c of kids.flat(9)) if (c !== null && c !== undefined && c !== false) e.append(c.nodeType ? c : document.createTextNode(String(c)));
  return e;
}
const store = {
  get(k, d = null) { try { const v = localStorage.getItem('ktv.' + k); return v === null ? d : JSON.parse(v); } catch { return d; } },
  set(k, v) { try { localStorage.setItem('ktv.' + k, JSON.stringify(v)); } catch {} },
  del(k) { try { localStorage.removeItem('ktv.' + k); } catch {} },
};
const sleep = ms => new Promise(r => setTimeout(r, ms));
let toastTimer = null;
function toast(msg, ms = 3500) {
  const t = document.getElementById('toast');
  t.textContent = msg;
  t.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => (t.hidden = true), ms);
}
function b64(s) { try { return decodeURIComponent(escape(atob(s || ''))); } catch { return s || ''; } }
function hhmm(d) { return d.toLocaleTimeString('fr-CA', { hour: '2-digit', minute: '2-digit' }); }
const spinner = () => h('div', { class: 'spin' });

// ---------- Dernier plantage ----------
window.addEventListener('error', e => { if (e && e.message && KTV.noteCrash) KTV.noteCrash(`${e.message} (${String(e.filename || '').split('/').pop()}:${e.lineno || 0})`); });
function lastCrash() { try { return KTV.lastCrash ? KTV.lastCrash() : null; } catch { return null; } }
function lastCrashText() { const c = lastCrash(); return c ? `${c.when} · v${c.version} · ${c.what}`.slice(0, 500) : null; }

// ---------- Licence (panneau Ktv) ----------
class LicenseError extends Error {}
async function checkLicense(code) {
  const clean = String(code || '').trim().toUpperCase().replace(/\s+/g, '');
  let res;
  const t0 = Date.now();
  try {
    res = await fetch(LICENSE_API, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        code: clean,
        device_id: KTV.deviceId,
        device_label: 'Ordinateur Windows',
        diag: { app_version: 'win-' + KTV.version, model: 'PC Windows', os: KTV.os || navigator.platform, net_ms: null, last_error: lastCrashText() },
      }),
    });
  } catch {
    throw new LicenseError('Impossible de joindre le serveur de licences. Vérifie ta connexion Internet.');
  }
  let data = null;
  try { data = await res.json(); } catch { throw new LicenseError('Réponse invalide du serveur de licences.'); }
  if (!data || !data.ok) throw Object.assign(new LicenseError(data?.error || 'Code refusé.'), { refused: !data?.server });
  data.net_ms = Date.now() - t0;
  const lic = { code: clean, name: data.name, expires: data.expires, account: data.account, brand: data.brand, seller: data.seller, checkedAt: Date.now(), graceDays: Number(data.grace_days) || 3 };
  store.set('license', lic);
  applyPanelLists(data);
  if (Array.isArray(data.messages)) store.set('messages', data.messages);
  if (data.command === 'reload' || data.command === 'clear_cache') cache.clear();
  return lic;
}
function portalToSource(id, p) {
  return p.type === 'm3u'
    ? { id, type: 'm3u', name: p.name || 'Ma liste', url: p.url, panel: true }
    : { id, type: 'xtream', name: p.name || 'Ma liste', server: normalizeServer(p.server), username: String(p.username || '').trim(), password: String(p.password || '').trim(), panel: true };
}
function applyPanelLists(data) {
  if (!('portal' in data)) return;
  let list = store.get('sources', []).filter(s => !s.panel);
  const panel = [];
  if (data.portal && (data.portal.type === 'xtream' || data.portal.type === 'm3u')) panel.push(portalToSource('panel', data.portal));
  for (const p of Array.isArray(data.portals) ? data.portals : []) {
    if (p && p.key && (p.type === 'xtream' || p.type === 'm3u')) panel.push(portalToSource('panel:' + p.key, p));
  }
  store.set('sources', [...panel, ...list]);
}

// ---------- Serveurs Xtream : une seule demande à la fois, 50 par minute au maximum ----------
const queue = [];
let busy = false;
const starts = [];
async function pump() {
  if (busy || !queue.length) return;
  const now = Date.now();
  while (starts.length && starts[0] < now - 60000) starts.shift();
  if (starts.length >= 50) { setTimeout(pump, starts[0] + 60000 - now + 50); return; }
  const last = starts[starts.length - 1] || 0;
  if (now - last < 700) { setTimeout(pump, 700 - (now - last)); return; }
  busy = true;
  starts.push(Date.now());
  const job = queue.shift();
  try { job.ok(await job.fn()); } catch (e) { job.ko(e); } finally { busy = false; pump(); }
}
function queued(fn, urgent = false) {
  return new Promise((ok, ko) => { (urgent ? queue.unshift.bind(queue) : queue.push.bind(queue))({ fn, ok, ko }); pump(); });
}
function normalizeServer(s) {
  s = String(s || '').trim().replace(/\/+$/, '');
  if (!/^https?:\/\//i.test(s)) s = 'http://' + s;
  return s.replace(/^(https?:\/\/)([^/?#]+)/i, (_, a, b) => a.toLowerCase() + b.toLowerCase());
}
const cache = new Map(); // demandes déjà faites pendant cette session
async function xapi(src, action, params = {}, { urgent = true, keep = true } = {}) {
  const q = new URLSearchParams({ username: src.username, password: src.password, ...(action ? { action } : {}), ...params });
  const url = `${src.server}/player_api.php?${q}`;
  if (keep && cache.has(url)) return cache.get(url);
  const data = await queued(async () => {
    let res;
    try { res = await fetch(url); } catch { throw new Error('Le serveur ne répond pas. Vérifie l’adresse (avec le port, ex. :8080) et ta connexion.'); }
    if (res.status === 401 || res.status === 403) throw new Error(`Identifiants refusés par le serveur (${res.status}).`);
    if (!res.ok) throw new Error(`Erreur du serveur (${res.status}).`);
    const txt = await res.text();
    try { return JSON.parse(txt); } catch { throw new Error('Réponse illisible du serveur.'); }
  }, urgent);
  if (keep) cache.set(url, data);
  return data;
}
const arr = v => (Array.isArray(v) ? v : v && typeof v === 'object' ? Object.values(v) : []);
async function xLogin(src) {
  const d = await xapi(src, '', {}, { keep: true });
  if (!d || !d.user_info) throw new Error('Ce n’est pas un serveur Xtream valide.');
  if (Number(d.user_info.auth) === 0) throw new Error('Identifiants refusés par le serveur.');
  if (d.user_info.status && d.user_info.status !== 'Active') throw new Error('Compte ' + d.user_info.status + ' chez le fournisseur.');
  return d;
}
function cats(list) { return arr(list).map(c => ({ id: String(c.category_id), name: String(c.category_name || 'Sans nom') })); }
async function loadLive(src) {
  if (src.type === 'm3u') return loadM3u(src);
  const info = await xLogin(src);
  const [c, s] = await Promise.all([xapi(src, 'get_live_categories'), xapi(src, 'get_live_streams')]);
  const fm = info.user_info.allowed_output_formats || [];
  const ext = !fm.length || fm.includes('ts') ? 'ts' : 'm3u8';
  const base = `${src.server}/live/${encodeURIComponent(src.username)}/${encodeURIComponent(src.password)}`;
  return {
    categories: cats(c),
    channels: arr(s).map((x, i) => ({ id: String(x.stream_id), num: Number(x.num) || i + 1, name: String(x.name || ''), logo: x.stream_icon || '', cat: String(x.category_id), url: `${base}/${x.stream_id}.${ext}` })),
  };
}
async function loadVod(src, kind) {
  const isS = kind === 'series';
  const [c, s] = await Promise.all([xapi(src, isS ? 'get_series_categories' : 'get_vod_categories'), xapi(src, isS ? 'get_series' : 'get_vod_streams', {}, { urgent: true })]);
  const base = `${src.server}/movie/${encodeURIComponent(src.username)}/${encodeURIComponent(src.password)}`;
  return {
    categories: cats(c),
    items: arr(s).map(x => ({
      id: String(isS ? x.series_id : x.stream_id),
      name: String(x.name || ''),
      cover: (isS ? x.cover : x.stream_icon) || '',
      cat: String(x.category_id),
      rating: x.rating || '',
      added: Number(isS ? x.last_modified : x.added) || 0,
      url: isS ? null : `${base}/${x.stream_id}.${x.container_extension || 'mp4'}`,
    })),
  };
}
async function seriesInfo(src, id) {
  const d = await xapi(src, 'get_series_info', { series_id: id });
  const base = `${src.server}/series/${encodeURIComponent(src.username)}/${encodeURIComponent(src.password)}`;
  const seasons = {};
  for (const [n, eps] of Object.entries(d?.episodes || {})) {
    seasons[n] = arr(eps).map(e => ({ id: String(e.id), num: Number(e.episode_num) || 0, title: e.title || `Épisode ${e.episode_num}`, url: `${base}/${e.id}.${e.container_extension || 'mp4'}` })).sort((a, b) => a.num - b.num);
  }
  return { info: d?.info || {}, seasons };
}
async function shortEpg(src, chan) {
  if (src.type !== 'xtream') return [];
  try {
    const d = await xapi(src, 'get_short_epg', { stream_id: chan.id, limit: 3 }, { urgent: false });
    return arr(d?.epg_listings).map(p => ({ title: b64(p.title), start: new Date(Number(p.start_timestamp) * 1000), end: new Date(Number(p.stop_timestamp) * 1000) }));
  } catch { return []; }
}

// ---------- Listes M3U ----------
async function loadM3u(src) {
  if (cache.has(src.url)) return cache.get(src.url);
  let txt;
  try {
    const res = await fetch(src.url);
    if (!res.ok) throw new Error(`Impossible de télécharger la liste (${res.status}).`);
    txt = await res.text();
  } catch (e) { throw new Error(e.message || 'Impossible de télécharger la liste.'); }
  if (!/#EXTM3U/i.test(txt.slice(0, 2000))) throw new Error('Ce lien ne contient pas une liste M3U valide.');
  const groups = new Map();
  const channels = [];
  let cur = null;
  for (const raw of txt.split(/\r?\n/)) {
    const l = raw.trim();
    if (l.startsWith('#EXTINF')) {
      const attr = k => (l.match(new RegExp(k + '="([^"]*)"')) || [])[1] || '';
      const g = attr('group-title') || 'Autres';
      if (!groups.has(g)) groups.set(g, String(groups.size + 1));
      cur = { name: l.split(',').slice(1).join(',').trim() || attr('tvg-name'), logo: attr('tvg-logo'), cat: groups.get(g) };
    } else if (l && !l.startsWith('#') && cur) {
      channels.push({ ...cur, id: String(channels.length + 1), num: channels.length + 1, url: l });
      cur = null;
    }
  }
  const out = { categories: [...groups].map(([name, id]) => ({ id, name })), channels };
  cache.set(src.url, out);
  return out;
}

// ---------- Favoris et reprise ----------
const favKey = (src, kind) => `fav.${src.id}.${kind}`;
const isFav = (src, kind, id) => store.get(favKey(src, kind), []).some(f => f.id === id);
function toggleFav(src, kind, item) {
  const list = store.get(favKey(src, kind), []);
  const i = list.findIndex(f => f.id === item.id);
  if (i >= 0) list.splice(i, 1); else list.unshift(item);
  store.set(favKey(src, kind), list);
  return i < 0;
}

// ---------- Lecteur vidéo ----------
let playerCleanup = null;
function attach(video, url, live) {
  let inst = null;
  const low = url.split('?')[0].toLowerCase();
  if (low.endsWith('.m3u8') && window.Hls && Hls.isSupported()) {
    inst = new Hls({ lowLatencyMode: false, maxBufferLength: 60, liveSyncDurationCount: 4, enableWorker: true });
    inst.loadSource(url);
    inst.attachMedia(video);
    inst.on(Hls.Events.ERROR, (_e, d) => { if (d.fatal) video.dispatchEvent(new Event('ktverror')); });
    return () => inst.destroy();
  }
  if ((low.endsWith('.ts') || (live && !/\.(mp4|mkv|avi|mov|m4v|webm)$/.test(low))) && window.mpegts && mpegts.getFeatureList().mseLivePlayback) {
    // Lecture fluide plutôt que « collée au direct » : on garde quelques secondes de réserve
    // et on ne saute jamais en avant pour rattraper le direct (c'est ce qui faisait saccader).
    inst = mpegts.createPlayer({ type: 'mpegts', isLive: !!live, url }, {
      enableWorker: true,
      enableStashBuffer: true,
      stashInitialSize: 1024 * 1024,
      liveBufferLatencyChasing: false,
      liveSync: false,
      lazyLoad: false,
      autoCleanupSourceBuffer: true,
      autoCleanupMaxBackwardDuration: 60,
      autoCleanupMinBackwardDuration: 30,
    });
    inst.attachMediaElement(video);
    inst.on(mpegts.Events.ERROR, () => video.dispatchEvent(new Event('ktverror')));
    inst.load();
    const p = inst.play();
    if (p && p.catch) p.catch(() => {});
    return () => { try { inst.pause(); inst.unload(); inst.detachMediaElement(); inst.destroy(); } catch {} };
  }
  video.src = url;
  video.play().catch(() => {});
  return () => { video.removeAttribute('src'); video.load(); };
}
function bindVideo(video, url, live, onFail) {
  const stop = attach(video, url, live);
  let started = false;
  let done = false;
  const ok = () => (started = true);
  const fail = () => { if (!started && !done) { done = true; onFail(); } };
  video.addEventListener('playing', ok);
  video.addEventListener('error', fail);
  video.addEventListener('ktverror', fail);
  const t = setTimeout(fail, 20000);
  return () => {
    done = true;
    clearTimeout(t);
    video.removeEventListener('playing', ok);
    video.removeEventListener('error', fail);
    video.removeEventListener('ktverror', fail);
    stop();
  };
}

const fmtTime = t => {
  t = Math.max(0, Math.floor(t || 0));
  const h2 = Math.floor(t / 3600), m = Math.floor((t % 3600) / 60), sec = t % 60;
  return (h2 ? h2 + ':' + String(m).padStart(2, '0') : m) + ':' + String(sec).padStart(2, '0');
};
const media = (path, q) => {
  const port = KTV.mediaPort ? KTV.mediaPort() : 0;
  return port ? `http://127.0.0.1:${port}/${path}?${new URLSearchParams(q)}` : null;
};
/** Comment lire un film : directement, ou par ffmpeg (son Dolby, .mkv, .avi, plusieurs langues…). */
async function planVod(url) {
  const probeUrl = media('probe', { u: url });
  if (!probeUrl) return { mode: 'direct', audios: [], subs: [] };
  let info = null;
  try { info = await (await fetch(probeUrl)).json(); } catch {}
  if (!info || !info.ok) return { mode: 'direct', audios: [], subs: [] };
  const v = (info.video || '').toLowerCase(), au = (info.audio || '').toLowerCase(), f = (info.format || '').toLowerCase();
  const goodV = ['h264', 'hevc'].includes(v);
  const goodA = !au || ['aac', 'mp3', 'opus', 'vorbis'].includes(au);
  const audios = info.audios || [], subs = info.subs || [];
  const base = { duration: info.duration, audios, subs, x264: !goodV };
  if (goodV && goodA && /mp4|mov/.test(f) && v === 'h264' && audios.length <= 1) return { ...base, mode: 'direct' };
  return { ...base, mode: 'proxy' };
}
const trackName = (t, i, kind) => [t.name || t.lang || (kind === 'a' ? 'Piste ' + (i + 1) : 'Sous-titres ' + (i + 1)), t.title && t.title !== t.name ? '· ' + t.title : '', t.codec ? `(${t.codec.toUpperCase()})` : ''].filter(Boolean).join(' ');

/** Lecteur plein écran. Direct : ↑ ↓ pour changer de chaîne. Films : barre de contrôle. Échap pour revenir. */
function openPlayer({ title, url, live, channels, index, src, resumeKey }) {
  closePlayer();
  let i = index || 0;
  const v = h('video', { autoplay: true });
  v.volume = store.get('vol', 1);
  v.muted = store.get('muted', false);
  const titleEl = h('h3', {}, title);
  const msg = h('div', { class: 'msg', hidden: true });
  const liveBox = live ? h('div', { class: 'live' }) : null;

  // --- barre de contrôle ---
  const bPlay = h('button', { class: 'cbtn', title: 'Lecture / pause (Espace)' }, '❚❚');
  const bBack = h('button', { class: 'cbtn', title: 'Reculer de 10 s (←)' }, '↺ 10');
  const bFwd = h('button', { class: 'cbtn', title: 'Avancer de 30 s (→)' }, '30 ↻');
  const tNow = h('span', { class: 'ctime' }, '0:00');
  const tDur = h('span', { class: 'ctime' }, '');
  const seek = h('input', { type: 'range', min: 0, max: 1000, value: 0, class: 'cseek' });
  const bMute = h('button', { class: 'cbtn', title: 'Son (M)' }, '🔊');
  const vol = h('input', { type: 'range', min: 0, max: 100, value: Math.round(v.volume * 100), class: 'cvol' });
  const bFull = h('button', { class: 'cbtn', title: 'Plein écran (F)', onclick: () => KTV.setFullscreen() }, '⛶');
  const bLang = h('button', { class: 'cbtn', title: 'Langue et sous-titres (L)', hidden: true }, '🗣 Langue');
  const langMenu = h('div', { class: 'cmenu', hidden: true });
  const bLive = h('button', { class: 'cbtn clive', title: 'Revenir au direct (D)' }, '● DIRECT');
  const tDelay = h('span', { class: 'ctime' }, '');
  const bRec = h('button', { class: 'cbtn', title: 'Enregistrer (R)' }, '⏺ Enregistrer');
  const bar = h('div', { class: 'cbar' }, live ? [bPlay, bBack, bFwd, bLive, tDelay, h('div', { style: { flex: 1 } }), bRec] : [bPlay, bBack, bFwd, tNow, seek, tDur], bLang, bMute, vol, bFull);

  const root = h('div', { class: 'player' }, v,
    h('div', { class: 'hud' }, h('button', { class: 'btn', onclick: closePlayer }, '← Retour'), titleEl),
    liveBox, bar, langMenu, msg);
  document.body.append(root);

  // --- son ---
  const drawMute = () => (bMute.textContent = v.muted || v.volume === 0 ? '🔇' : '🔊');
  bMute.onclick = () => { v.muted = !v.muted; store.set('muted', v.muted); drawMute(); };
  vol.oninput = () => { v.volume = vol.value / 100; v.muted = false; store.set('vol', v.volume); store.set('muted', false); drawMute(); };
  drawMute();

  // --- lecture ---
  let stop = null;
  let offset = 0; // films lus par ffmpeg : position de départ du flux
  let duration = 0;
  let plan = null;
  let aTrack = store.get('lang.audio', null); // langue préférée (ex. « fre »)
  let aIdx = 0;
  let sIdx = -1;
  const now = () => offset + (v.currentTime || 0);
  const drawLang = () => {
    if (!plan || (plan.audios.length <= 1 && !plan.subs.length)) { bLang.hidden = true; return; }
    bLang.hidden = false;
    const row = (label, on, fn) => h('button', { class: 'crow' + (on ? ' on' : ''), onclick: () => { langMenu.hidden = true; fn(); } }, (on ? '✓ ' : '') + label);
    langMenu.replaceChildren(
      plan.audios.length > 1 ? h('div', { class: 'chead' }, 'Langue (son)') : null,
      ...(plan.audios.length > 1 ? plan.audios.map((t, k) => row(trackName(t, k, 'a'), k === aIdx, () => { aIdx = k; store.set('lang.audio', t.lang || null); startVod(now()); drawLang(); })) : []),
      plan.subs.length ? h('div', { class: 'chead' }, 'Sous-titres') : null,
      ...(plan.subs.length ? [row('Aucun', sIdx < 0, () => { sIdx = -1; startVod(now()); drawLang(); }),
        ...plan.subs.map((t, k) => row(trackName(t, k, 's'), k === sIdx, () => { sIdx = k; startVod(now()); drawLang(); }))] : []),
      plan.subs.length ? h('div', { class: 'muted small', style: { padding: '6px 10px 2px', maxWidth: '300px' } }, 'Les sous-titres demandent plus de travail à l’ordinateur : la reprise peut prendre quelques secondes.') : null);
  };
  bLang.onclick = () => { langMenu.hidden = !langMenu.hidden; };
  const showError = (u, ttl) => {
    msg.hidden = false;
    msg.replaceChildren(h('div', {}, live ? 'Cette chaîne ne joue pas en ce moment.' : 'Impossible de lire ce contenu.'),
      h('div', { class: 'muted small' }, live ? 'Essaie une autre chaîne. Si aucune ne fonctionne, vérifie ton abonnement.' : 'Le fichier est peut-être introuvable sur le serveur. Réessaie dans un moment.'),
      h('button', { class: 'btn primary', onclick: () => (live ? (tap ? playShift(bufPos()) : playLive(u, ttl)) : startVod(now())) }, '↻ Réessayer'));
  };
  // --- direct : pause, différé et enregistrement (une seule connexion au fournisseur) ---
  // Le direct passe par la mémoire de Ktv dès qu'on ouvre une chaîne : on peut donc reculer
  // jusqu'au moment où la chaîne a été ouverte (une heure au maximum), même sans avoir mis pause.
  let curUrl = url;
  let tap = null; // { id, t0, rec, recAt }
  let frozen = false; // direct sur pause
  let pausedPos = 0;
  let shiftAt = 0;
  let ctBase = null; // heure du lecteur au début de la relecture
  let lag = 0; // retard normal du direct (temps de connexion et de chargement), qui ne compte pas comme du différé
  let measureLag = false;
  let liveGen = 0; // change à chaque nouvelle chaîne : une réponse en retard est ignorée
  const KEEP = 3540; // un peu moins que ce que la mémoire garde (1 h)
  const tapDur = () => (tap ? (Date.now() - tap.t0) / 1000 : 0);
  const minPos = () => Math.max(0, tapDur() - KEEP);
  const bufPos = () => (frozen ? pausedPos : shiftAt + (ctBase === null ? 0 : Math.max(0, (v.currentTime || 0) - ctBase)));
  v.addEventListener('playing', () => {
    if (ctBase !== null) return;
    ctBase = v.currentTime || 0;
    if (measureLag) { measureLag = false; lag = Math.max(0, tapDur() - bufPos()); }
  });
  const delayNow = () => (tap ? Math.max(0, tapDur() - bufPos() - lag) : 0);
  const tapCall = async (path, q) => {
    const u = media(path, q);
    if (!u) throw new Error('Fonction non disponible.');
    const r = await (await fetch(u)).json();
    if (!r.ok) throw new Error(r.error || 'Erreur');
    return r;
  };
  const freezeFrame = () => {
    try {
      const c = document.createElement('canvas');
      c.width = v.videoWidth || 1280; c.height = v.videoHeight || 720;
      c.getContext('2d').drawImage(v, 0, 0, c.width, c.height);
      v.poster = c.toDataURL('image/jpeg', 0.85);
    } catch {}
  };
  const startTap = async rec => {
    const r = await tapCall('tap/start', { u: curUrl, name: titleEl.textContent, rec: rec ? 1 : 0 });
    tap = { id: r.id, t0: Date.now(), rec: !!rec, recAt: rec ? Date.now() : 0 };
  };
  const dropTap = (keepRec = false) => {
    if (!tap) return;
    const t = tap;
    tap = null;
    tapCall('tap/set', { id: t.id, view: 0, rec: keepRec && t.rec ? 1 : 0 }).then(r => { if (r.saved) toast('Enregistrement gardé dans « Enregistrements » ✓'); }).catch(() => {});
    if (keepRec && t.rec) addBgRec({ id: t.id, name: titleEl.textContent, recAt: t.recAt, url: curUrl });
  };
  const playShift = (at, atLive = false) => {
    if (stop) stop();
    frozen = false;
    measureLag = atLive;
    msg.hidden = true;
    shiftAt = Math.max(minPos(), at);
    ctBase = null;
    const u = media('shift.ts', { id: tap.id, at: shiftAt.toFixed(1) });
    stop = bindVideo(v, u, true, () => showError(curUrl, titleEl.textContent));
    v.play().catch(() => {});
  };
  const livePause = async () => {
    if (frozen) return;
    const pos = tap ? bufPos() : 0;
    freezeFrame();
    v.pause();
    if (stop) { stop(); stop = null; }
    frozen = true;
    pausedPos = pos;
    drawLive();
    if (!tap) {
      try { await startTap(false); pausedPos = 0; }
      catch (e) { toast('Pause impossible : ' + e.message); frozen = false; playLive(curUrl, titleEl.textContent); }
    }
    drawLive();
  };
  const liveResume = () => { if (frozen && tap) playShift(pausedPos); drawLive(); };
  const goLive = () => {
    if (!tap) { if (frozen) { frozen = false; playLive(curUrl, titleEl.textContent); } return; }
    playShift(Math.max(0, tapDur() - 3), true);
    drawLive();
  };
  const isShifted = () => frozen || delayNow() > 6;
  const liveJump = d => {
    if (!tap) return;
    if (d > 0 && !isShifted()) return; // déjà au direct
    const from = bufPos();
    const p = Math.max(minPos(), from + d);
    if (d < 0 && from - p < 1) return toast(tapDur() >= KEEP ? 'Ktv garde la dernière heure seulement.' : 'Début de la mémoire : Ktv garde ce que tu regardes depuis que la chaîne est ouverte.', 4000);
    if (p >= tapDur() - lag - 4) return goLive();
    if (frozen) { pausedPos = p; drawLive(); } else playShift(p);
  };
  const recToggle = async () => {
    if (tap && tap.rec) {
      try { const r = await tapCall('tap/set', { id: tap.id, rec: 0 }); tap.rec = false; if (r.saved) toast('Enregistrement arrêté. Il est dans « 📼 Enregistrements ».', 5000); } catch (e) { toast(e.message); }
      return drawLive();
    }
    try {
      if (tap) { await tapCall('tap/set', { id: tap.id, rec: 1, name: titleEl.textContent }); tap.rec = true; tap.recAt = Date.now(); }
      else {
        // on lisait le fournisseur directement : on passe par la mémoire pour garder une seule connexion
        if (stop) { stop(); stop = null; }
        await startTap(true);
        if (!frozen) playShift(0, true);
      }
      toast('⏺ Enregistrement commencé');
    } catch (e) { toast('Enregistrement impossible : ' + e.message); if (!tap && !frozen) playLive(curUrl, titleEl.textContent); }
    drawLive();
  };
  const drawLive = () => {
    if (!live) return;
    const delay = delayNow();
    const shifted = isShifted();
    bPlay.textContent = frozen ? '▶' : '❚❚';
    bBack.hidden = !tap;
    bFwd.hidden = !tap || !shifted;
    bLive.classList.toggle('on', !shifted);
    bLive.textContent = shifted ? '⏭ Revenir au direct' : '● DIRECT';
    tDelay.textContent = shifted ? (frozen ? '⏸ En pause · ' : 'En différé · ') + '−' + fmtTime(delay) : '';
    bRec.classList.toggle('rec', !!tap?.rec);
    bRec.textContent = tap?.rec ? '⏹ Arrêter · ' + fmtTime((Date.now() - tap.recAt) / 1000) : '⏺ Enregistrer';
  };
  if (live) {
    bPlay.onclick = () => (frozen ? liveResume() : livePause());
    bBack.onclick = () => liveJump(-10);
    bFwd.onclick = () => liveJump(30);
    bLive.onclick = goLive;
    bRec.onclick = recToggle;
  }
  // Ouvre la chaîne en passant par la mémoire. Si la chaîne s'enregistre déjà en arrière-plan,
  // on reprend cet enregistrement au lieu d'ouvrir une deuxième connexion.
  const openBuffered = async (u, ttl, gen) => {
    const bg = takeBgRec(u);
    if (bg) {
      try {
        const info = await tapCall('tap/info', { id: bg.id });
        await tapCall('tap/set', { id: bg.id, view: 1 });
        if (gen !== liveGen) { tapCall('tap/set', { id: bg.id, view: 0 }).catch(() => {}); addBgRec(bg); return true; }
        tap = { id: bg.id, t0: Date.now() - info.dur * 1000, rec: !!info.rec, recAt: bg.recAt };
        playShift(Math.max(0, info.dur - 3), true);
        return true;
      } catch (e) { /* l'enregistrement est fini : on ouvre la chaîne normalement */ }
    }
    let r;
    try { r = await tapCall('tap/start', { u, name: ttl, rec: 0 }); } catch (e) { return false; }
    if (gen !== liveGen) { tapCall('tap/set', { id: r.id, view: 0 }).catch(() => {}); return true; }
    tap = { id: r.id, t0: Date.now(), rec: false, recAt: 0 };
    playShift(0, true);
    return true;
  };
  const playLive = async (u, ttl) => {
    if (stop) { stop(); stop = null; }
    const gen = ++liveGen;
    msg.hidden = true;
    titleEl.textContent = ttl;
    curUrl = u;
    frozen = false;
    v.removeAttribute('poster');
    if (liveBox && channels) {
      const c = channels[i];
      liveBox.replaceChildren(h('div', { style: { fontWeight: 700 } }, `${c.num}  ${c.name}`), h('div', { class: 'muted small' }, '↑ ↓ changer de chaîne · ← reculer · Échap revenir'));
      shortEpg(src, c).then(e => { if (e[0] && channels[i] === c) liveBox.append(h('div', { style: { marginTop: '6px' } }, `${hhmm(e[0].start)} – ${hhmm(e[0].end)}  ${e[0].title}`)); });
    }
    const buffered = !tap && (await openBuffered(u, ttl, gen));
    if (gen !== liveGen) return;
    if (!buffered && !tap) stop = bindVideo(v, u, true, () => showError(u, ttl)); // sans mémoire : directement chez le fournisseur
    drawLive();
  };
  const startVod = at => {
    if (stop) stop();
    msg.hidden = true;
    if (sIdx >= 0 || aIdx > 0) plan.mode = 'proxy';
    if (plan.mode === 'proxy') {
      offset = Math.max(0, Math.floor(at || 0));
      const q = { u: url, t: offset, v: plan.x264 ? 'x264' : 'copy', a: aIdx };
      if (sIdx >= 0) Object.assign(q, { s: sIdx, sc: plan.subs[sIdx]?.codec || '' });
      const u = media('play.ts', q);
      stop = bindVideo(v, u, true, () => showError(u, title));
    } else {
      offset = 0;
      stop = bindVideo(v, url, false, () => showError(url, title));
      if (at > 0) v.addEventListener('loadedmetadata', () => { v.currentTime = at; }, { once: true });
    }
  };
  const seekTo = t => {
    const d = duration || v.duration || 0;
    t = Math.max(0, d ? Math.min(t, d - 2) : t);
    if (plan && plan.mode === 'proxy') startVod(t);
    else v.currentTime = t;
  };
  if (live) playLive(url, title);
  else {
    msg.hidden = false;
    msg.replaceChildren(h('div', { class: 'spin' }), h('div', { class: 'muted small' }, 'Préparation du film…'));
    planVod(url).then(p => {
      plan = p;
      duration = p.duration || 0;
      // langue préférée : la même que la dernière fois, sinon le français s'il existe
      const pref = aTrack || 'fre';
      const k = p.audios.findIndex(t => t.lang === pref || (pref === 'fre' && t.lang === 'fra'));
      if (k > 0) aIdx = k;
      drawLang();
      let start = 0;
      if (resumeKey) {
        const pos = store.get('pos.' + resumeKey, 0);
        if (pos > 30 && (!duration || pos < duration - 60)) start = pos;
      }
      startVod(start);
    });
  }

  // --- mise à jour de la barre ---
  let dragging = false;
  seek.addEventListener('input', () => { dragging = true; const d = duration || v.duration || 0; tNow.textContent = fmtTime((seek.value / 1000) * d); });
  seek.addEventListener('change', () => { dragging = false; const d = duration || v.duration || 0; if (d) seekTo((seek.value / 1000) * d); });
  if (!live) {
    bPlay.onclick = () => (v.paused ? v.play() : v.pause());
    bBack.onclick = () => seekTo(now() - 10);
    bFwd.onclick = () => seekTo(now() + 30);
    v.addEventListener('play', () => (bPlay.textContent = '❚❚'));
    v.addEventListener('pause', () => (bPlay.textContent = '▶'));
  }
  v.addEventListener('playing', () => (msg.hidden = true));
  v.addEventListener('click', () => { if (!live) v.paused ? v.play() : v.pause(); else bPlay.onclick(); });
  const tick = setInterval(() => {
    if (live) return drawLive();
    const d = duration || (isFinite(v.duration) ? v.duration : 0);
    tDur.textContent = d ? fmtTime(d) : '';
    if (!dragging) {
      tNow.textContent = fmtTime(now());
      seek.value = d ? Math.round((now() / d) * 1000) : 0;
    }
    if (resumeKey && now() > 0) store.set('pos.' + resumeKey, Math.floor(now()));
  }, 500);
  if (resumeKey) v.addEventListener('ended', () => store.del('pos.' + resumeKey));

  // --- souris et clavier ---
  let idle = null;
  const wake = () => { root.classList.remove('idle'); clearTimeout(idle); idle = setTimeout(() => { if (!dragging) root.classList.add('idle'); }, 3000); };
  root.addEventListener('mousemove', wake);
  wake();
  const onKey = e => {
    if (e.target && e.target.tagName === 'INPUT' && e.key !== 'Escape' && e.key !== ' ') return;
    wake();
    if (e.key === 'Escape') { e.preventDefault(); closePlayer(); }
    else if (e.key === 'f' || e.key === 'F' || e.key === 'F11') { e.preventDefault(); KTV.setFullscreen(); }
    else if (e.key === 'm' || e.key === 'M') bMute.onclick();
    else if ((e.key === 'l' || e.key === 'L') && !bLang.hidden) bLang.onclick();
    else if (live && e.key === ' ') { e.preventDefault(); bPlay.onclick(); }
    else if (live && (e.key === 'r' || e.key === 'R')) recToggle();
    else if (live && (e.key === 'd' || e.key === 'D')) goLive();
    else if (live && tap && e.key === 'ArrowLeft') { e.preventDefault(); liveJump(-10); }
    else if (live && tap && e.key === 'ArrowRight') { e.preventDefault(); liveJump(30); }
    else if (live && channels && (e.key === 'ArrowUp' || e.key === 'ArrowDown' || e.key === 'PageUp' || e.key === 'PageDown')) {
      e.preventDefault();
      if (tap?.rec) { dropTap(true); toast('⏺ L’enregistrement continue en arrière-plan. Pour l’arrêter : ⏹ en haut à droite.', 6000); }
      else dropTap();
      frozen = false;
      i = (i + (e.key === 'ArrowUp' || e.key === 'PageUp' ? -1 : 1) + channels.length) % channels.length;
      playLive(channels[i].url, channels[i].name);
    } else if (!live && e.key === ' ') { e.preventDefault(); v.paused ? v.play() : v.pause(); }
    else if (!live && e.key === 'ArrowRight') { e.preventDefault(); seekTo(now() + 30); }
    else if (!live && e.key === 'ArrowLeft') { e.preventDefault(); seekTo(now() - 10); }
    else if (!live && (e.key === 'ArrowUp' || e.key === 'ArrowDown')) {
      e.preventDefault();
      v.volume = Math.max(0, Math.min(1, v.volume + (e.key === 'ArrowUp' ? 0.1 : -0.1)));
      v.muted = false; vol.value = Math.round(v.volume * 100); store.set('vol', v.volume); drawMute();
    }
  };
  window.addEventListener('keydown', onKey, true);
  v.addEventListener('dblclick', () => KTV.setFullscreen());
  playerCleanup = () => {
    window.removeEventListener('keydown', onKey, true);
    clearInterval(tick);
    liveGen++; // une chaîne encore en train de s'ouvrir ne doit plus démarrer
    if (stop) stop();
    if (tap) dropTap(tap.rec && confirm('Un enregistrement est en cours. Le continuer en arrière-plan ?\n\nOK = continuer · Annuler = l’arrêter et le garder'));
    clearTimeout(idle);
    KTV.setFullscreen(false);
    root.remove();
  };
}
function closePlayer() { if (playerCleanup) { const c = playerCleanup; playerCleanup = null; c(); } }

// ---------- Enregistrements en arrière-plan ----------
const bgRecs = [];
let bgBox = null;
function addBgRec(r) { bgRecs.push(r); drawBgRecs(); }
/** Retire et rend l'enregistrement en arrière-plan de cette chaîne, s'il y en a un. */
function takeBgRec(url) {
  const k = bgRecs.findIndex(r => r.url && r.url === url);
  if (k < 0) return null;
  const [r] = bgRecs.splice(k, 1);
  drawBgRecs();
  return r;
}
function drawBgRecs() {
  if (!bgBox) { bgBox = h('div', { class: 'bgrecs' }); document.body.append(bgBox); }
  bgBox.hidden = !bgRecs.length;
  bgBox.replaceChildren(...bgRecs.map(r => h('div', { class: 'bgrec' }, h('span', { class: 'dot' }), h('span', {}, `${r.name} · ${fmtTime((Date.now() - r.recAt) / 1000)}`),
    h('button', { class: 'btn', onclick: async () => {
      bgRecs.splice(bgRecs.indexOf(r), 1); drawBgRecs();
      const u = media('tap/set', { id: r.id, rec: 0, view: 0 });
      try { const x = await (await fetch(u)).json(); if (x.saved) toast('Enregistrement gardé dans « Enregistrements » ✓'); } catch {}
    } }, '⏹ Arrêter'))));
}
setInterval(() => { if (bgRecs.length) drawBgRecs(); }, 1000);
// un enregistrement en arrière-plan qui s'est arrêté tout seul (chaîne coupée, disque plein) disparaît de la liste
setInterval(async () => {
  for (const r of [...bgRecs]) {
    const u = media('tap/info', { id: r.id });
    if (!u) continue;
    try {
      const x = await (await fetch(u)).json();
      if (!x.ok || !x.rec) { bgRecs.splice(bgRecs.indexOf(r), 1); drawBgRecs(); toast(`L’enregistrement de « ${r.name} » s’est arrêté. Il est dans « 📼 Enregistrements ».`, 6000); }
    } catch {}
  }
}, 5000);

// ---------- Contrôle parental ----------
const ADULT_RE = /(\b(adult|adulte|adultes|adults|xxx|porn|porno|érotique|erotique|erotic|hentai)\b)|18\s*\+|\+\s*18|for adults/i;
const isAdult = name => !!name && ADULT_RE.test(name);
let parentalOpen = false;
const pinCode = () => { const p = store.get('pin', '0000'); return /^\d{4}$/.test(p) ? p : '0000'; };
function askPin(text = 'Entre le code parental pour ouvrir cette section.') {
  return new Promise(resolve => {
    const inp = h('input', { type: 'password', inputmode: 'numeric', maxlength: 4, placeholder: '••••', style: { fontSize: '26px', letterSpacing: '10px', textAlign: 'center', maxWidth: '180px' } });
    const err = h('div', { class: 'err small' });
    let closeIt;
    const ok = () => {
      if (inp.value === pinCode()) { parentalOpen = true; closeIt(); resolve(true); }
      else { err.textContent = 'Code incorrect.'; inp.value = ''; inp.focus(); }
    };
    inp.addEventListener('keydown', e => { if (e.key === 'Enter') ok(); });
    closeIt = sheet(h('div', { style: { flex: 1, textAlign: 'center' } }, h('h2', {}, '🔒 Contrôle parental'), h('p', { class: 'muted' }, text), inp, err,
      h('div', { class: 'row', style: { justifyContent: 'center', marginTop: '14px' } }, h('button', { class: 'btn primary', onclick: ok }, 'Ouvrir')),
      h('p', { class: 'muted small' }, 'Code par défaut : 0000. Tu peux le changer dans Paramètres.')), () => resolve(false));
    setTimeout(() => inp.focus(), 50);
  });
}

// ---------- Écran : enregistrements ----------
async function tabRecs(main) {
  main.replaceChildren(h('div', { class: 'top' }, h('h2', {}, '📼 Enregistrements')), spinner());
  const list = KTV.recs ? await KTV.recs() : [];
  const size = b => (b > 1e9 ? (b / 1e9).toFixed(1) + ' Go' : Math.round(b / 1e6) + ' Mo');
  const rows = list.map(r => h('div', { class: 'ep', onclick: () => (r.busy ? toast('Cet enregistrement est encore en cours.') : openPlayer({ title: r.name, url: r.file, live: false, resumeKey: 'r.' + r.name })) },
    h('span', { class: 'en' }, r.busy ? '⏺' : '▶'), h('span', { style: { flex: 1 } }, r.name), h('span', { class: 'muted small' }, size(r.size)),
    r.busy ? null : h('button', { class: 'btn danger', onclick: async e => { e.stopPropagation(); if (confirm(`Supprimer « ${r.name} » ?`)) { await KTV.delRec(r.file); tabRecs(main); } } }, 'Supprimer')));
  main.replaceChildren(h('div', { class: 'top' }, h('h2', {}, '📼 Enregistrements'), h('button', { class: 'btn', onclick: () => KTV.openRecs && KTV.openRecs() }, '📂 Ouvrir le dossier')),
    h('div', { class: 'page' }, rows.length ? h('div', { style: { maxWidth: '820px' } }, rows)
      : h('div', { class: 'empty' }, h('p', {}, 'Aucun enregistrement.'), h('p', { class: 'small' }, 'Pendant une chaîne en direct, clique sur « ⏺ Enregistrer » (ou touche R). Les fichiers vont dans Vidéos › Ktv.'))));
}

// ---------- Écran : activation ----------
function screenActivation(error = '') {
  closePlayer();
  const input = h('input', { placeholder: 'KING-XXXX-XXXX', value: store.get('license')?.code || '', style: { textTransform: 'uppercase', fontSize: '20px', letterSpacing: '1px' } });
  const err = h('div', { class: 'err small' }, error);
  const go = h('button', { class: 'btn primary', style: { width: '100%', marginTop: '6px' } }, 'Activer');
  const submit = async () => {
    go.disabled = true; go.textContent = 'Vérification…'; err.textContent = '';
    try { await checkLicense(input.value); screenLists(); }
    catch (e) { err.textContent = e.message; go.disabled = false; go.textContent = 'Activer'; }
  };
  go.onclick = submit;
  input.addEventListener('keydown', e => e.key === 'Enter' && submit());
  $app.replaceChildren(h('div', { class: 'center' }, h('div', { class: 'panel' },
    h('div', { class: 'logo' }, 'K', h('b', {}, 'tv'), h('i')),
    h('h1', {}, 'Active Ktv'),
    h('p', { class: 'muted' }, 'Entre ton numéro de licence. L’ordinateur compte comme un de tes appareils.'),
    h('div', { class: 'field' }, input), err, go,
    h('p', { class: 'muted small', style: { marginTop: '18px' } }, 'Pas encore de licence ? ', h('a', { href: 'https://kingtvquebec.ca/', target: '_blank', style: { color: 'var(--cyan)' } }, 'kingtvquebec.ca')))));
  input.focus();
}

// ---------- Écran : mes listes ----------
function sources() { return store.get('sources', []); }
function screenLists() {
  closePlayer();
  const lic = store.get('license');
  const list = sources();
  const cards = list.map(s => h('div', { class: 'card click', onclick: () => openSource(s) },
    h('h3', {}, (s.type === 'm3u' ? '📄 ' : '📡 ') + s.name),
    h('div', { class: 'muted small' }, s.type === 'm3u' ? 'Liste M3U' : s.server.replace(/^https?:\/\//, '') + ' · ' + s.username),
    s.panel ? h('div', { class: 'small', style: { marginTop: '8px', color: 'var(--cyan)' } }, '🔒 Envoyée par ton fournisseur') : null,
    !s.panel ? h('div', { class: 'row', style: { marginTop: '12px' } },
      h('button', { class: 'btn', onclick: e => { e.stopPropagation(); screenAddList(s); } }, 'Modifier'),
      h('button', { class: 'btn danger', onclick: e => { e.stopPropagation(); if (confirm(`Supprimer la liste « ${s.name} » ?`)) { store.set('sources', sources().filter(x => x.id !== s.id)); screenLists(); } } }, 'Supprimer')) : null));
  $app.replaceChildren(h('div', { class: 'main', style: { height: '100%' } },
    h('div', { class: 'top' }, h('div', { class: 'logo', style: { fontSize: '28px' } }, 'K', h('b', {}, 'tv'), h('i')), h('h2', {}, 'Mes listes'),
      h('button', { class: 'btn', onclick: screenSettings }, '⚙️ Paramètres'),
      h('button', { class: 'btn primary', onclick: () => screenAddList() }, '➕ Ajouter une liste')),
    ...messageBanners(),
    h('div', { class: 'page' }, list.length ? h('div', { class: 'cards' }, cards)
      : h('div', { class: 'empty' }, h('p', {}, 'Aucune liste pour l’instant.'), h('p', { class: 'small' }, 'Ajoute ta liste Xtream ou M3U, ou demande à ton fournisseur de te l’envoyer par le panneau.'),
        h('button', { class: 'btn primary', onclick: () => screenAddList() }, '➕ Ajouter une liste'))),
    lic ? h('div', { class: 'muted small', style: { padding: '0 22px 14px' } }, `Licence ${lic.code}${lic.expires ? ' · jusqu’au ' + lic.expires.split('-').reverse().join('/') : ' · à vie'}`) : null));
  const last = store.get('current');
  if (list.length === 1 && !screenLists.shown) { screenLists.shown = true; openSource(list[0]); }
  else if (last && !screenLists.shown) { screenLists.shown = true; const s = list.find(x => x.id === last); if (s) openSource(s); }
  screenLists.shown = true;
}
function messageBanners() {
  const seen = store.get('seen', []);
  return store.get('messages', []).filter(m => !seen.includes(m.id)).map(m => {
    const el = h('div', { class: 'banner' + (m.level === 'warn' ? ' warn' : '') }, h('span', {}, m.level === 'warn' ? '⚠️' : '✉️'), h('p', {}, m.text),
      h('button', { class: 'btn', onclick: () => { store.set('seen', [...store.get('seen', []), m.id]); el.remove(); } }, 'OK'));
    return el;
  });
}
function screenAddList(edit = null) {
  let type = edit?.type || 'xtream';
  const f = {
    name: h('input', { value: edit?.name || '', placeholder: 'Ex. Ma liste' }),
    server: h('input', { value: edit?.server || '', placeholder: 'http://exemple.com:8080' }),
    user: h('input', { value: edit?.username || '' }),
    pass: h('input', { value: edit?.password || '', type: 'password' }),
    url: h('input', { value: edit?.url || '', placeholder: 'http://…' }),
  };
  const err = h('div', { class: 'err small' });
  const box = h('div');
  const tabs = h('div', { class: 'tabs3' });
  const draw = () => {
    tabs.replaceChildren(...[['xtream', 'Xtream Codes'], ['m3u', 'Lien M3U']].map(([k, l]) => h('button', { class: 'btn' + (type === k ? ' on' : ''), onclick: () => { type = k; draw(); } }, l)));
    box.replaceChildren(h('div', { class: 'field' }, h('label', {}, 'Nom (optionnel)'), f.name),
      ...(type === 'xtream'
        ? [h('div', { class: 'field' }, h('label', {}, 'Serveur'), f.server), h('div', { class: 'field' }, h('label', {}, 'Nom d’utilisateur'), f.user), h('div', { class: 'field' }, h('label', {}, 'Mot de passe'), f.pass)]
        : [h('div', { class: 'field' }, h('label', {}, 'Lien M3U'), f.url)]));
  };
  draw();
  const save = h('button', { class: 'btn primary' }, 'Enregistrer');
  save.onclick = async () => {
    err.textContent = '';
    const s = type === 'xtream'
      ? { id: edit?.id || 'l' + Date.now(), type, name: f.name.value.trim() || 'Ma liste', server: normalizeServer(f.server.value), username: f.user.value.trim(), password: f.pass.value.trim() }
      : { id: edit?.id || 'l' + Date.now(), type, name: f.name.value.trim() || 'Ma liste', url: f.url.value.trim() };
    if (type === 'xtream' && (!f.server.value.trim() || !s.username)) return (err.textContent = 'Entre l’adresse du serveur et le nom d’utilisateur.');
    if (type === 'm3u' && !/^https?:\/\//i.test(s.url)) return (err.textContent = 'Le lien doit commencer par http:// ou https://');
    save.disabled = true; save.textContent = 'Vérification…';
    try {
      if (type === 'xtream') await xLogin(s); else await loadM3u(s);
      const list = sources().filter(x => x.id !== s.id);
      store.set('sources', [...list, s]);
      openSource(s);
    } catch (e) {
      err.textContent = e.message;
      save.disabled = false; save.textContent = 'Enregistrer';
    }
  };
  $app.replaceChildren(h('div', { class: 'center' }, h('div', { class: 'panel' },
    h('h1', { style: { marginTop: 0 } }, edit ? 'Modifier la liste' : 'Nouvelle liste'), tabs, box, err,
    h('div', { class: 'row', style: { marginTop: '14px' } }, h('button', { class: 'btn', onclick: screenLists }, 'Annuler'), save))));
}
function screenSettings() {
  closePlayer();
  const lic = store.get('license') || {};
  const recheck = h('button', { class: 'btn' }, 'Vérifier ma licence');
  recheck.onclick = async () => { recheck.disabled = true; try { await checkLicense(lic.code); toast('Licence vérifiée ✓'); screenSettings(); } catch (e) { toast(e.message); recheck.disabled = false; } };
  $app.replaceChildren(h('div', { class: 'main', style: { height: '100%' } },
    h('div', { class: 'top' }, h('button', { class: 'btn', onclick: screenLists }, '← Mes listes'), h('h2', {}, 'Paramètres')),
    h('div', { class: 'page' }, h('div', { class: 'cards' },
      h('div', { class: 'card' }, h('h3', {}, 'Licence'), h('p', {}, h('b', {}, lic.code || '—')),
        h('p', { class: 'muted small' }, lic.expires ? 'Valide jusqu’au ' + lic.expires.split('-').reverse().join('/') : 'Licence à vie'), recheck),
      lic.account ? h('div', { class: 'card' }, h('h3', {}, 'Mon compte en ligne'), h('p', { class: 'muted small' }, 'Gère tes appareils et tes listes de ton téléphone.'),
        h('p', {}, 'Code d’accès : ', h('b', {}, lic.account)), h('a', { href: `${ACCOUNT_URL}?code=${encodeURIComponent(lic.code)}&k=${encodeURIComponent(lic.account)}`, target: '_blank', class: 'btn' }, 'Ouvrir Mon compte')) : null,
      serviceCard(),
      parentalCard(),
      crashCard(),
      h('div', { class: 'card' }, h('h3', {}, 'Raccourcis'), h('p', { class: 'small muted', html: 'F ou F11 : plein écran<br>Échap : quitter la vidéo<br>↑ ↓ : chaîne précédente / suivante<br>Espace : pause (direct, films et séries)<br>← → : reculer 10 s / avancer 30 s (en direct : jusqu’à 1 h en arrière)<br>D : revenir au direct · R : enregistrer<br>L : langue et sous-titres · M : couper le son' })),
      h('div', { class: 'card' }, h('h3', {}, 'À propos'), h('p', { class: 'muted small' }, `Ktv pour Windows · version ${KTV.version}`),
        h('button', { class: 'btn', style: { marginBottom: '10px' }, onclick: () => { updateAsked = true; if (updateState.state === 'ready') KTV.installUpdate(); else { toast('Recherche d’une mise à jour…'); KTV.checkUpdate(); } } }, 'Rechercher une mise à jour'),
        h('p', { class: 'muted small' }, 'Les mises à jour se font toutes seules : Ktv te propose de redémarrer quand une nouvelle version est prête.'), h('p', { class: 'muted small' }, 'Ktv est un lecteur : aucun contenu n’est fourni.'),
        h('button', { class: 'btn danger', onclick: () => { if (confirm('Retirer la licence de cet ordinateur ?')) { store.del('license'); screenActivation(); } } }, 'Retirer la licence'))))));
}

function fmtDate(d) { return d.toLocaleDateString('fr-CA', { day: 'numeric', month: 'long', year: 'numeric' }); }
function serviceCard() {
  const body = h('div', {}, spinner());
  const card = h('div', { class: 'card' }, h('h3', {}, 'Expiration du service'), body);
  const list = sources().filter(s => s.type === 'xtream');
  if (!list.length) { body.replaceChildren(h('p', { class: 'muted small' }, 'Aucune liste Xtream : la date d’expiration n’est pas disponible.')); return card; }
  (async () => {
    const rows = [];
    for (const s of list) {
      try {
        const u = (await xLogin(s)).user_info || {};
        const exp = Number(u.exp_date);
        const left = exp ? Math.ceil((exp * 1000 - Date.now()) / 86400000) : null;
        rows.push(h('div', { style: { marginBottom: '10px' } }, h('div', { style: { fontWeight: 700 } }, s.name),
          h('div', { class: left !== null && left <= 7 ? 'err small' : 'small' }, exp ? `Expire le ${fmtDate(new Date(exp * 1000))}` + (left > 0 ? ` (dans ${left} jour${left > 1 ? 's' : ''})` : ' (expiré)') : 'Sans date d’expiration'),
          h('div', { class: 'muted small' }, [u.max_connections ? `Connexions : ${u.active_cons || 0} / ${u.max_connections}` : '', u.status ? 'Statut : ' + (u.status === 'Active' ? 'actif' : u.status) : ''].filter(Boolean).join(' · '))));
      } catch (e) { rows.push(h('div', { style: { marginBottom: '10px' } }, h('div', { style: { fontWeight: 700 } }, s.name), h('div', { class: 'err small' }, e.message))); }
    }
    body.replaceChildren(...rows);
  })();
  return card;
}
function parentalCard() {
  const cur = h('input', { type: 'password', inputmode: 'numeric', maxlength: 4, placeholder: 'Code actuel' });
  const nw = h('input', { type: 'password', inputmode: 'numeric', maxlength: 4, placeholder: 'Nouveau code (4 chiffres)' });
  const nw2 = h('input', { type: 'password', inputmode: 'numeric', maxlength: 4, placeholder: 'Confirmer le nouveau code' });
  const err = h('div', { class: 'err small' });
  const save = () => {
    err.textContent = '';
    if (cur.value !== pinCode()) return (err.textContent = 'Le code actuel est incorrect.');
    if (!/^\d{4}$/.test(nw.value)) return (err.textContent = 'Le nouveau code doit avoir 4 chiffres.');
    if (nw.value !== nw2.value) return (err.textContent = 'Les deux nouveaux codes ne sont pas pareils.');
    store.set('pin', nw.value);
    parentalOpen = false;
    cur.value = nw.value = nw2.value = '';
    toast('Code parental changé ✓');
  };
  return h('div', { class: 'card' }, h('h3', {}, '🔒 Code parental'),
    h('p', { class: 'muted small' }, 'Protège les sections pour adultes (films, séries et chaînes). Code par défaut : 0000.'),
    h('div', { class: 'field' }, cur), h('div', { class: 'field' }, nw), h('div', { class: 'field' }, nw2), err,
    h('div', { class: 'row' }, h('button', { class: 'btn primary', onclick: save }, 'Changer le code'),
      parentalOpen ? h('button', { class: 'btn', onclick: () => { parentalOpen = false; toast('Sections pour adultes verrouillées 🔒'); screenSettings(); } }, 'Reverrouiller') : null));
}
function crashCard() {
  const c = lastCrash();
  return h('div', { class: 'card' }, h('h3', {}, 'Dernier plantage'),
    c ? [h('p', { class: 'small' }, fmtDate(new Date(c.when)) + ' à ' + hhmm(new Date(c.when)) + ' · version ' + c.version),
      h('p', { class: 'muted small', style: { wordBreak: 'break-word', maxHeight: '120px', overflow: 'auto' } }, c.what),
      h('button', { class: 'btn', onclick: () => { KTV.clearCrash && KTV.clearCrash(); screenSettings(); } }, 'Effacer')]
      : h('p', { class: 'muted small' }, 'Aucun plantage noté. 👍'));
}

// ---------- Écran principal d'une liste ----------
let current = null; // { src, tab }
function openSource(src) {
  store.set('current', src.id);
  current = { src, tab: 'live' };
  renderMain();
}
function renderMain() {
  closePlayer();
  const { src } = current;
  const lic = store.get('license') || {};
  const nav = (key, icon, label, onclick) => h('button', { class: 'nav' + (current.tab === key ? ' on' : ''), onclick: onclick || (() => { current.tab = key; renderMain(); }) }, h('span', { class: 'ic' }, icon), label);
  const others = sources().filter(s => s.id !== src.id);
  const side = h('div', { class: 'side' },
    h('div', { class: 'brand' }, lic.brand?.logo ? h('img', { src: lic.brand.logo, alt: lic.brand.name || '' }) : h('div', { class: 'logo', style: { fontSize: '30px' } }, 'K', h('b', {}, 'tv'), h('i'))),
    nav('live', '📺', 'En direct'),
    src.type === 'xtream' ? nav('movies', '🎬', 'Films') : null,
    src.type === 'xtream' ? nav('series', '🎞️', 'Séries') : null,
    nav('favs', '⭐', 'Favoris'),
    nav('search', '🔍', 'Recherche'),
    nav('recs', '📼', 'Enregistrements'),
    h('div', { class: 'grow' }),
    others.length ? h('div', { class: 'lbl' }, 'Mes listes') : null,
    h('button', { class: 'nav on', style: { cursor: 'default' } }, h('span', { class: 'ic' }, '▶'), src.name),
    ...others.slice(0, 8).map(s => h('button', { class: 'nav', onclick: () => openSource(s) }, h('span', { class: 'ic' }, '📡'), s.name)),
    h('div', { class: 'sep' }),
    nav('reload', '🔄', 'Actualiser', () => { cache.clear(); toast('Actualisation…'); renderMain(); }),
    nav('lists', '☰', 'Mes listes', () => { current = null; screenLists(); }),
    nav('settings', '⚙️', 'Paramètres', screenSettings));
  const main = h('div', { class: 'main' });
  $app.replaceChildren(h('div', { class: 'shell' }, side, main));
  if (current.tab === 'live') tabLive(main);
  else if (current.tab === 'movies' || current.tab === 'series') tabVod(main, current.tab);
  else if (current.tab === 'favs') tabFavs(main);
  else if (current.tab === 'search') tabSearch(main);
  else if (current.tab === 'recs') tabRecs(main);
}
function errorBox(e, retry) {
  return h('div', { class: 'empty' }, h('p', { class: 'err' }, e.message || String(e)), h('button', { class: 'btn', onclick: retry }, '↻ Réessayer'));
}

// --- En direct ---
async function tabLive(main) {
  const { src } = current;
  main.replaceChildren(h('div', { class: 'top' }, h('h2', {}, 'En direct')), ...messageBanners(), spinner());
  let data;
  try { data = await loadLive(src); } catch (e) { main.replaceChildren(h('div', { class: 'top' }, h('h2', {}, 'En direct')), errorBox(e, () => tabLive(main))); return; }
  if (current?.src !== src || current.tab !== 'live') return;
  const counts = {};
  for (const c of data.channels) counts[c.cat] = (counts[c.cat] || 0) + 1;
  const adultCats = new Set(data.categories.filter(c => isAdult(c.name)).map(c => c.id));
  const visible = () => (parentalOpen ? data.channels : data.channels.filter(c => !adultCats.has(c.cat)));
  const catList = [{ id: '*', name: 'Toutes les chaînes' }, ...data.categories.filter(c => counts[c.id])];
  let cat = store.get('lastcat.' + src.id, '*');
  if (!catList.some(c => c.id === cat) || (adultCats.has(cat) && !parentalOpen)) cat = '*';
  const catsCol = h('div', { class: 'col cats' });
  const chansCol = h('div', { class: 'col chans' });
  const video = h('video', { autoplay: true, muted: false });
  const vmsg = h('div', { class: 'msg' }, 'Choisis une chaîne. Double-clic ou Entrée pour le plein écran.');
  const epg = h('div', { class: 'epg col' });
  let shown = [];
  let sel = -1;
  let stopPrev = null;
  const drawCats = () => catsCol.replaceChildren(...catList.map(c => h('div', { class: 'cat' + (c.id === cat ? ' on' : ''), onclick: async () => {
    if (adultCats.has(c.id) && !parentalOpen && !(await askPin())) return;
    cat = c.id; store.set('lastcat.' + src.id, cat); drawCats(); drawChans();
  } }, h('span', {}, (adultCats.has(c.id) && !parentalOpen ? '🔒 ' : '') + c.name), h('span', { class: 'n' }, c.id === '*' ? visible().length : counts[c.id]))));
  const drawChans = () => {
    shown = cat === '*' ? visible() : data.channels.filter(c => c.cat === cat);
    chansCol.replaceChildren(...shown.slice(0, 3000).map((c, i) => {
      const star = h('button', { class: 'star' + (isFav(src, 'live', c.id) ? ' on' : ''), title: 'Favori', onclick: e => { e.stopPropagation(); star.classList.toggle('on', toggleFav(src, 'live', c)); } }, '★');
      return h('div', { class: 'chan' + (i === sel ? ' on' : ''), onclick: () => preview(i), ondblclick: () => full(i) },
        h('span', { class: 'num' }, c.num), c.logo ? h('img', { src: c.logo, loading: 'lazy', onerror: e => (e.target.style.visibility = 'hidden') }) : h('img', { style: { visibility: 'hidden' } }), h('span', { class: 'nm' }, c.name), star);
    }));
  };
  const preview = async i => {
    sel = i;
    [...chansCol.children].forEach((el, k) => el.classList.toggle('on', k === i));
    const c = shown[i];
    if (stopPrev) stopPrev();
    vmsg.hidden = false; vmsg.textContent = 'Chargement…';
    video.addEventListener('playing', () => (vmsg.hidden = true), { once: true });
    stopPrev = bindVideo(video, c.url, true, () => { vmsg.hidden = false; vmsg.textContent = 'Cette chaîne ne joue pas en ce moment.'; });
    epg.replaceChildren(h('div', { class: 'now' }, c.name), h('div', { class: 'muted small' }, 'Guide…'));
    const e = await shortEpg(src, c);
    if (shown[sel] !== c) return;
    const now = Date.now();
    epg.replaceChildren(h('div', { class: 'now' }, c.name), ...(e.length ? e.slice(0, 2).map((p, k) => h('div', { style: { marginTop: '10px' } },
      h('div', { class: 'time' }, (k === 0 ? 'Maintenant · ' : 'Ensuite · ') + hhmm(p.start) + ' – ' + hhmm(p.end)), h('div', {}, p.title),
      k === 0 ? h('div', { class: 'bar' }, h('i', { style: { width: Math.max(0, Math.min(100, ((now - p.start) / (p.end - p.start)) * 100)) + '%' } })) : null))
      : [h('div', { class: 'muted small', style: { marginTop: '8px' } }, 'Pas d’horaire pour cette chaîne.')]));
  };
  const full = i => {
    if (stopPrev) { stopPrev(); stopPrev = null; }
    openPlayer({ title: shown[i].name, url: shown[i].url, live: true, channels: shown, index: i, src });
  };
  const keys = e => {
    if (playerCleanup || current?.tab !== 'live' || document.activeElement?.tagName === 'INPUT') return;
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      const n = Math.max(0, Math.min(shown.length - 1, sel + (e.key === 'ArrowDown' ? 1 : -1)));
      preview(n);
      chansCol.children[n]?.scrollIntoView({ block: 'nearest' });
    } else if (e.key === 'Enter' && sel >= 0) full(sel);
  };
  window.addEventListener('keydown', keys);
  const obs = new MutationObserver(() => { if (!main.isConnected) { window.removeEventListener('keydown', keys); if (stopPrev) stopPrev(); obs.disconnect(); } });
  obs.observe($app, { childList: true, subtree: true });
  drawCats();
  drawChans();
  main.replaceChildren(h('div', { class: 'top' }, h('h2', {}, 'En direct'), h('span', { class: 'muted small' }, `${data.channels.length} chaînes`)), ...messageBanners(),
    h('div', { class: 'body' }, catsCol, chansCol, h('div', { class: 'preview' }, h('div', { class: 'vbox', ondblclick: () => sel >= 0 && full(sel) }, video, vmsg), epg)));
}

// --- Films et séries ---
async function tabVod(main, kind) {
  const { src } = current;
  const title = kind === 'movies' ? 'Films' : 'Séries';
  main.replaceChildren(h('div', { class: 'top' }, h('h2', {}, title)), spinner(), h('p', { class: 'muted small', style: { textAlign: 'center' } }, 'La première fois, le catalogue peut prendre un moment à charger.'));
  let data;
  try { data = await loadVod(src, kind); } catch (e) { main.replaceChildren(h('div', { class: 'top' }, h('h2', {}, title)), errorBox(e, () => tabVod(main, kind))); return; }
  if (current?.src !== src || current.tab !== kind) return;
  const counts = {};
  for (const it of data.items) counts[it.cat] = (counts[it.cat] || 0) + 1;
  const adultCats = new Set(data.categories.filter(c => isAdult(c.name)).map(c => c.id));
  const catList = [{ id: '*', name: 'Tout' }, ...data.categories.filter(c => counts[c.id])];
  let cat = store.get(`lastcat.${src.id}.${kind}`, catList.find(c => c.id !== '*' && !adultCats.has(c.id))?.id || '*');
  if (!catList.some(c => c.id === cat) || (adultCats.has(cat) && !parentalOpen)) cat = '*';
  let sort = store.get('sort.' + kind, 'default');
  const sortSel = h('select', { class: 'sortsel', title: 'Trier' }, ...[['default', 'Trier : par défaut'], ['recent', 'Ajouts récents'], ['az', 'De A à Z'], ['za', 'De Z à A']].map(([k, l]) => h('option', { value: k, selected: k === sort }, l)));
  sortSel.addEventListener('change', () => { sort = sortSel.value; store.set('sort.' + kind, sort); drawGrid(); });
  const catsCol = h('div', { class: 'col cats' });
  const grid = h('div', { class: 'col grid' });
  const filter = h('input', { placeholder: 'Filtrer…' });
  const drawCats = () => catsCol.replaceChildren(...catList.map(c => h('div', { class: 'cat' + (c.id === cat ? ' on' : ''), onclick: async () => {
    if (adultCats.has(c.id) && !parentalOpen && !(await askPin())) return;
    cat = c.id; store.set(`lastcat.${src.id}.${kind}`, cat); drawCats(); drawGrid();
  } }, h('span', {}, (adultCats.has(c.id) && !parentalOpen ? '🔒 ' : '') + c.name), h('span', { class: 'n' }, c.id === '*' ? data.items.length : counts[c.id]))));
  const drawGrid = () => {
    const q = filter.value.trim().toLowerCase();
    let items = data.items.filter(it => (cat === '*' ? parentalOpen || !adultCats.has(it.cat) : it.cat === cat) && (!q || it.name.toLowerCase().includes(q)));
    items = sortItems(items, sort);
    grid.scrollTop = 0;
    if (!items.length) return grid.replaceChildren(h('div', { class: 'empty' }, 'Rien ici.'));
    // affichage par paquets de 120 : on ajoute la suite en descendant
    let n = 0;
    const sentinel = h('div', { class: 'more' });
    const addMore = () => {
      const frag = document.createDocumentFragment();
      for (const it of items.slice(n, n + 120)) frag.append(posterCard(src, kind, it));
      n += 120;
      sentinel.before(frag);
      if (n >= items.length) io.disconnect();
    };
    if (grid._io) grid._io.disconnect();
    const io = new IntersectionObserver(es => { if (es.some(e => e.isIntersecting)) addMore(); }, { root: grid, rootMargin: '800px' });
    grid._io = io;
    grid.replaceChildren(sentinel);
    addMore();
    io.observe(sentinel);
  };
  filter.addEventListener('input', () => { clearTimeout(filter._t); filter._t = setTimeout(drawGrid, 250); });
  drawCats();
  drawGrid();
  main.replaceChildren(h('div', { class: 'top' }, h('h2', {}, title), sortSel, filter), h('div', { class: 'body' }, catsCol, grid));
}
const collator = new Intl.Collator('fr', { sensitivity: 'base', numeric: true });
const sortName = n => String(n || '').replace(/^\s*(\|[^|]*\||\[[^\]]*\]|[A-Z]{2,4}\s*[-:|]\s+)/, '').replace(/^[^\p{L}\p{N}]+/u, '');
function sortItems(items, sort) {
  if (sort === 'recent') return [...items].sort((a, b) => (b.added || 0) - (a.added || 0));
  if (sort === 'az' || sort === 'za') {
    const k = items.map(it => [sortName(it.name), it]);
    k.sort((a, b) => collator.compare(a[0], b[0]) * (sort === 'za' ? -1 : 1));
    return k.map(x => x[1]);
  }
  return items;
}
function posterCard(src, kind, it) {
  // image chargée seulement quand l'affiche arrive à l'écran (loading=lazy)
  const img = it.cover ? h('img', { src: it.cover, loading: 'lazy', decoding: 'async', alt: '', onerror: e => e.target.remove() }) : null;
  return h('div', { class: 'poster', onclick: () => (kind === 'movies' ? movieSheet(src, it) : seriesSheet(src, it)) },
    h('div', { class: 'img' }, it.name, img),
    h('div', { class: 't', title: it.name }, it.name));
}
function sheet(...kids) {
  const onClose = typeof kids[kids.length - 1] === 'function' ? kids.pop() : null;
  const m = h('div', { class: 'modal', onclick: e => e.target === m && close() });
  let closed = false;
  const close = () => { if (closed) return; closed = true; m.remove(); window.removeEventListener('keydown', esc); if (onClose) onClose(); };
  const esc = e => { if (e.key === 'Escape' && !playerCleanup) close(); };
  window.addEventListener('keydown', esc);
  m.append(h('div', { class: 'sheet' }, h('button', { class: 'btn close', onclick: close }, '✕'), ...kids));
  document.body.append(m);
  return close;
}
async function movieSheet(src, it) {
  const info = h('div', {}, spinner());
  const fav = h('button', { class: 'btn' }, isFav(src, 'movies', it.id) ? '★ Retirer des favoris' : '☆ Ajouter aux favoris');
  fav.onclick = () => { fav.textContent = toggleFav(src, 'movies', it) ? '★ Retirer des favoris' : '☆ Ajouter aux favoris'; };
  const pos = store.get(`pos.m.${src.id}.${it.id}`, 0);
  sheet(h('div', { class: 'cover', style: { backgroundImage: it.cover ? `url("${it.cover.replace(/"/g, '%22')}")` : 'none' } }),
    h('div', { style: { flex: 1 } }, h('h2', {}, it.name), info,
      h('div', { class: 'row', style: { marginTop: '18px' } },
        h('button', { class: 'btn primary', onclick: () => openPlayer({ title: it.name, url: it.url, live: false, resumeKey: `m.${src.id}.${it.id}` }) }, pos > 30 ? `▶ Reprendre (${Math.floor(pos / 60)} min)` : '▶ Lire'), fav)));
  try {
    const d = await xapi(src, 'get_vod_info', { vod_id: it.id });
    const i = d?.info || {};
    info.replaceChildren(...[h('div', { class: 'meta' }, [i.releasedate || i.year, i.genre, i.duration, i.rating ? '★ ' + i.rating : ''].filter(Boolean).join(' · ')),
      h('div', { class: 'plot' }, i.plot || i.description || ''), i.cast ? h('p', { class: 'muted small' }, 'Avec : ' + i.cast) : null].filter(Boolean));
  } catch { info.replaceChildren(); }
}
async function seriesSheet(src, it) {
  const body = h('div', {}, spinner());
  const fav = h('button', { class: 'btn' }, isFav(src, 'series', it.id) ? '★ Retirer des favoris' : '☆ Ajouter aux favoris');
  fav.onclick = () => { fav.textContent = toggleFav(src, 'series', it) ? '★ Retirer des favoris' : '☆ Ajouter aux favoris'; };
  sheet(h('div', { class: 'cover', style: { backgroundImage: it.cover ? `url("${it.cover.replace(/"/g, '%22')}")` : 'none' } }),
    h('div', { style: { flex: 1, minWidth: 0 } }, h('h2', {}, it.name), fav, body));
  let d;
  try { d = await seriesInfo(src, it.id); } catch (e) { body.replaceChildren(h('p', { class: 'err' }, e.message)); return; }
  const nums = Object.keys(d.seasons).sort((a, b) => Number(a) - Number(b));
  if (!nums.length) { body.replaceChildren(h('p', { class: 'muted' }, 'Aucun épisode.')); return; }
  let season = store.get(`season.${src.id}.${it.id}`, nums[0]);
  if (!nums.includes(season)) season = nums[0];
  const eps = h('div');
  const tabs = h('div', { class: 'seasons' });
  const draw = () => {
    tabs.replaceChildren(...nums.map(n => h('button', { class: 'btn' + (n === season ? ' primary' : ''), onclick: () => { season = n; store.set(`season.${src.id}.${it.id}`, n); draw(); } }, 'Saison ' + n)));
    const list = d.seasons[season];
    eps.replaceChildren(...list.map((e, k) => {
      const key = `e.${src.id}.${e.id}`;
      const p = store.get('pos.' + key, 0);
      return h('div', { class: 'ep', onclick: () => openPlayer({ title: `${it.name} · S${season} É${e.num}`, url: e.url, live: false, resumeKey: key }) },
        h('span', { class: 'en' }, e.num), h('span', { style: { flex: 1 } }, e.title), p > 30 ? h('span', { class: 'done' }, `en cours · ${Math.floor(p / 60)} min`) : null);
    }));
  };
  draw();
  body.replaceChildren(h('div', { class: 'meta', style: { marginTop: '12px' } }, [d.info.releaseDate || d.info.year, d.info.genre].filter(Boolean).join(' · ')),
    h('div', { class: 'plot' }, d.info.plot || ''), tabs, eps);
}

// --- Favoris ---
function tabFavs(main) {
  const { src } = current;
  const live = store.get(favKey(src, 'live'), []);
  const movies = store.get(favKey(src, 'movies'), []);
  const series = store.get(favKey(src, 'series'), []);
  const sections = [];
  if (live.length) sections.push(h('h3', {}, 'Chaînes'), h('div', { class: 'col chans', style: { width: 'auto', maxWidth: '640px' } }, ...live.map((c, i) =>
    h('div', { class: 'chan', onclick: () => openPlayer({ title: c.name, url: c.url, live: true, channels: live, index: i, src }) }, h('span', { class: 'num' }, c.num),
      c.logo ? h('img', { src: c.logo }) : h('img', { style: { visibility: 'hidden' } }), h('span', { class: 'nm' }, c.name)))));
  if (movies.length) sections.push(h('h3', {}, 'Films'), h('div', { class: 'grid', style: { padding: 0 } }, movies.map(it => posterCard(src, 'movies', it))));
  if (series.length) sections.push(h('h3', {}, 'Séries'), h('div', { class: 'grid', style: { padding: 0 } }, series.map(it => posterCard(src, 'series', it))));
  main.replaceChildren(h('div', { class: 'top' }, h('h2', {}, 'Favoris')),
    h('div', { class: 'page' }, sections.length ? sections : h('div', { class: 'empty' }, 'Aucun favori. Clique sur ★ à côté d’une chaîne, ou sur « Ajouter aux favoris » dans un film ou une série.')));
}

// --- Recherche ---
function tabSearch(main) {
  const { src } = current;
  const input = h('input', { placeholder: 'Chercher une chaîne, un film, une série…', style: { maxWidth: '520px' } });
  const out = h('div', { class: 'page' }, h('div', { class: 'empty' }, 'Tape au moins 2 lettres.'));
  const run = async () => {
    const q = input.value.trim().toLowerCase();
    if (q.length < 2) return;
    out.replaceChildren(spinner());
    const res = [];
    try {
      const live = await loadLive(src);
      const adultLive = new Set(live.categories.filter(c => isAdult(c.name)).map(c => c.id));
      const ch = live.channels.filter(c => c.name.toLowerCase().includes(q) && (parentalOpen || !adultLive.has(c.cat))).slice(0, 60);
      if (ch.length) res.push(h('h3', {}, 'Chaînes'), h('div', { class: 'col chans', style: { width: 'auto', maxWidth: '640px' } }, ch.map((c, i) =>
        h('div', { class: 'chan', onclick: () => openPlayer({ title: c.name, url: c.url, live: true, channels: ch, index: i, src }) }, h('span', { class: 'num' }, c.num), h('span', { class: 'nm' }, c.name)))));
      if (src.type === 'xtream') {
        for (const kind of ['movies', 'series']) {
          const d = await loadVod(src, kind);
          const adultV = new Set(d.categories.filter(c => isAdult(c.name)).map(c => c.id));
          const items = d.items.filter(it => it.name.toLowerCase().includes(q) && (parentalOpen || !adultV.has(it.cat))).slice(0, 60);
          if (items.length) res.push(h('h3', {}, kind === 'movies' ? 'Films' : 'Séries'), h('div', { class: 'grid', style: { padding: 0 } }, items.map(it => posterCard(src, kind, it))));
        }
      }
    } catch (e) { res.push(h('p', { class: 'err' }, e.message)); }
    if (input.value.trim().toLowerCase() !== q) return;
    out.replaceChildren(...(res.length ? res : [h('div', { class: 'empty' }, 'Aucun résultat.')]));
  };
  input.addEventListener('input', () => { clearTimeout(input._t); input._t = setTimeout(run, 400); });
  main.replaceChildren(h('div', { class: 'top' }, h('h2', {}, 'Recherche'), input), out);
  input.focus();
}

// ---------- Mises à jour ----------
let updateState = { state: 'idle' };
let updateAsked = false;
let updateBar = null;
KTV.onUpdate(u => {
  updateState = u;
  if (u.state === 'ready') showUpdateBar();
  else if (u.state === 'none' && updateAsked) toast('Ktv est à jour ✓');
  else if (u.state === 'downloading' && updateAsked) toast('Nouvelle version trouvée : téléchargement…');
  else if (u.state === 'error' && updateAsked) toast('Impossible de vérifier les mises à jour pour l’instant.');
  updateAsked = false;
});
function showUpdateBar() {
  if (updateBar) return;
  updateBar = h('div', { class: 'banner', style: { position: 'fixed', left: '50%', bottom: '20px', transform: 'translateX(-50%)', margin: 0, zIndex: 90, maxWidth: '640px' } },
    h('span', {}, '⬇️'), h('p', {}, `La version ${updateState.version || 'nouvelle'} de Ktv est prête.`),
    h('button', { class: 'btn primary', onclick: () => KTV.installUpdate() }, 'Redémarrer maintenant'),
    h('button', { class: 'btn', onclick: () => { updateBar.remove(); } }, 'Plus tard'));
  document.body.append(updateBar);
}

// ---------- Démarrage ----------
window.addEventListener('keydown', e => { if (e.key === 'F11') { e.preventDefault(); KTV.setFullscreen(); } });
async function start() {
  const lic = store.get('license');
  if (!lic) return screenActivation();
  try {
    await checkLicense(lic.code);
  } catch (e) {
    // code refusé (expiré, suspendu…) : retour à l'activation. Pas d'Internet : on garde la licence quelques jours.
    if (e.refused) return screenActivation(e.message);
    if (Date.now() - (lic.checkedAt || 0) > (lic.graceDays || 3) * 86400000) return screenActivation('Connexion requise pour vérifier ta licence.');
  }
  screenLists();
}
// vérification de la licence toutes les 10 minutes (messages, listes du panneau, suspension)
setInterval(async () => {
  const lic = store.get('license');
  if (!lic) return;
  try { await checkLicense(lic.code); } catch (e) { if (e.refused) screenActivation(e.message); }
}, 10 * 60 * 1000);
start();
