'use strict';
/* =====================================================================
   ESTRUCTURA DEL SCRIPT  (cada bloque es independiente; si el proyecto
   crece, cada uno se puede mover a su propio archivo .js)

   1. CONFIG      ajustes
   2. UTILS       funciones pequeñas
   3. DB          conexión con la nube (Worker + Backblaze); nada se guarda en el dispositivo
   4. TAGS        lectura de datos del archivo (nombre, autor, carátula)
   5. STATE       estado de la app
   6. PLAYER      reproducción, cola, aleatorio, repetir
   7. LIBRARY     importar, favoritos, eliminar, listas
   8. UI          dibujar pantalla, menús, diálogos
   9. EVENTS      conectar botones y atajos
   10. INIT       arranque
   ===================================================================== */

/* ============================ 1. CONFIG ============================ */
const CONFIG = {
  logoSrc: 'assets/logo.svg',  // logo de la app (también se usa en el estado vacío)
  rememberLogin: false,        // false = la sesión se borra al cerrar la pestaña (nada queda en el dispositivo); true = recordar la sesión
  coverMaxPx: 512,             // tamaño máximo de carátula guardada
  seekStepSec: 5,              // salto con flechas ← →
  volumeStep: 0.05,            // cambio con flechas ↑ ↓
  defaultVolume: 0.8,
  maxFileMB: 50,               // límite por archivo del almacenamiento gratuito
  storageLimitGB: 10,          // cupo gratuito de Backblaze (para el círculo de espacio)
  loginPassword: '088808',     // contraseña de la ventana de acceso (debe coincidir con ACCESS_PASSWORD en worker/worker.js)
  /* Worker de Cloudflare: es el único servidor (inicio de sesión, biblioteca y archivos en Backblaze B2) */
  workerUrl: 'https://orpheus-audio.frozxd162.workers.dev',
};

/* ============================ 2. UTILS ============================= */
const $  = (s, r = document) => r.querySelector(s);
const $$ = (s, r = document) => [...r.querySelectorAll(s)];
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const uid = () => (crypto.randomUUID ? crypto.randomUUID() : Date.now().toString(36) + Math.random().toString(36).slice(2));
const pad = n => String(n).padStart(2, '0');
function fmt(sec) {
  sec = Math.max(0, Math.floor(sec || 0));
  const h = Math.floor(sec / 3600), m = Math.floor(sec % 3600 / 60), s = sec % 60;
  return h ? `${h}:${pad(m)}:${pad(s)}` : `${m}:${pad(s)}`;
}
function fmtTotal(sec) {
  const m = Math.round(sec / 60);
  if (m < 60) return `${m} min`;
  return `${Math.floor(m / 60)} h ${m % 60} min`;
}
function hash(str) { let h = 0; for (const c of String(str)) h = (h * 31 + c.charCodeAt(0)) >>> 0; return h; }
function readAsDataURL(blob) {
  return new Promise((res, rej) => { const r = new FileReader(); r.onload = () => res(r.result); r.onerror = () => rej(r.error); r.readAsDataURL(blob); });
}
const collator = new Intl.Collator(undefined, { sensitivity: 'base', numeric: true });
function shuffleArray(a) { for (let i = a.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [a[i], a[j]] = [a[j], a[i]]; } return a; }
function mimeFor(name, type) {
  if (type) return type;
  const ext = (name.split('.').pop() || '').toLowerCase();
  return ({mp3:'audio/mpeg', m4a:'audio/mp4', aac:'audio/aac', ogg:'audio/ogg', oga:'audio/ogg', opus:'audio/ogg', wav:'audio/wav', flac:'audio/flac', weba:'audio/webm'})[ext] || 'audio/mpeg';
}

/* ============================== 3. DB ============================== */
/* Todo vive en línea. NADA se guarda en el dispositivo:
   · La biblioteca (títulos, listas, ajustes) se descarga al abrir la página y vive solo en la memoria de la pestaña.
   · Cada cambio se envía al Worker de Cloudflare, que lo guarda en un archivo JSON dentro de Backblaze B2.
   · Audio y carátulas se piden por streaming desde Backblaze y tampoco se guardan.
   · La sesión se guarda solo mientras la pestaña esté abierta (CONFIG.rememberLogin = true la haría permanente). */

/* ---- Cloud: el Worker de Cloudflare (sesión, biblioteca y archivos en Backblaze B2) ---- */
const Cloud = (() => {
  const W = CONFIG.workerUrl.replace(/\/+$/, ''), SKEY = 'orpheus-token', enc = encodeURIComponent;
  const keep = CONFIG.rememberLogin ? localStorage : sessionStorage;
  let session = null;                                   // { token, exp }
  try { session = JSON.parse(keep.getItem(SKEY)); } catch (e) { session = null; }
  if (!session || !session.token) session = null;

  const save = s => {
    session = s;
    try { s ? keep.setItem(SKEY, JSON.stringify(s)) : keep.removeItem(SKEY); } catch (e) {}
  };
  function fail(msg, status) { const e = new Error(msg); e.status = status; return e; }

  /* Llamada al Worker. Un error sin "status" significa que no hay conexión */
  async function call(path, opts = {}, withAuth = true) {
    const headers = { ...(opts.headers || {}) };
    if (withAuth) {
      if (!session) throw fail('Sin sesión', 401);
      headers.Authorization = 'Bearer ' + session.token;
    }
    const r = await fetch(W + path, { ...opts, headers, cache: 'no-store' });
    if (r.ok || r.status === 304) return r;
    let m = ''; try { const j = await r.json(); m = j.error || j.message || ''; } catch (e) {}
    if (withAuth && r.status === 401) save(null);       // el Worker ya no acepta esta sesión
    throw fail(m || `Error ${r.status}`, r.status);
  }
  const post = body => ({ method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });

  return {
    hasSession: () => !!session,
    signIn: async password => {
      const r = await call('/login', post({ password }), false);
      let data;
      try { data = await r.json(); } catch (e) { throw fail('El Worker no devolvió una sesión válida', 500); }
      if (!data || !data.token) throw fail('El Worker no devolvió una sesión válida', 500);
      save(data);
    },
    signOut: () => save(null),

    /* Biblioteca (títulos, listas, favoritos, ajustes): un archivo JSON en Backblaze */
    async pullLibrary(etag) {
      const r = await call('/library', { headers: etag ? { 'If-None-Match': etag } : {} });
      if (r.status === 304) return { same: true };
      const j = await r.json();
      return { etag: r.headers.get('ETag') || '', items: j.items || {}, lists: j.lists || {}, prefs: j.prefs || {} };
    },
    pushPatch: async (patch, baseEtag) => {
      const r = await call('/library/patch', post({ ...patch, etag: baseEtag || '' }));
      try { return await r.json(); } catch (e) { return null; }
    },

    /* Archivos: audio y carátulas (bucket privado) */
    uploadFile: (id, blob, onProgress) => new Promise((resolve, reject) => {
      if (!session) return reject(fail('Sin sesión', 401));
      const xhr = new XMLHttpRequest();
      xhr.open('PUT', W + '/f/' + enc(id));
      xhr.setRequestHeader('Authorization', 'Bearer ' + session.token);
      xhr.setRequestHeader('Content-Type', blob.type || 'application/octet-stream');
      xhr.upload.onprogress = e => { if (onProgress) onProgress(e.loaded, e.lengthComputable ? e.total : blob.size); };
      xhr.onload = () => {
        if (xhr.status >= 200 && xhr.status < 300) return resolve();
        let m = ''; try { const j = JSON.parse(xhr.responseText); m = j.error || j.message || ''; } catch (e) {}
        if (xhr.status === 401) save(null);
        reject(fail(m || `Error ${xhr.status}`, xhr.status));
      };
      xhr.onerror = () => reject(fail('Sin conexión', 0));
      xhr.onabort = () => reject(fail('Subida cancelada', 0));
      xhr.send(blob);
    }),
    uploadCover: async (id, dataUrl) => {
      const blob = await (await fetch(dataUrl)).blob();
      await call('/f/' + enc('cov-' + id), { method: 'PUT', headers: { 'Content-Type': 'image/jpeg' }, body: blob });
    },
    removeFile: id => call('/f/' + enc(id), { method: 'DELETE' }),
    /* Enlaces temporales (6 h) para reproducir por streaming o mostrar carátulas */
    async signedUrl(id) {
      const j = await (await call('/sign', post({ id }))).json();
      if (!j.url) throw fail('No se pudo preparar el archivo', 500);
      return j.url;
    },
    async signedUrls(ids) { return (await (await call('/sign-many', post({ ids }))).json()).urls || {}; },
  };
})();

/* ---- DB: lo que usa el resto de la app (misma interfaz de siempre, ahora en memoria + nube) ---- */
const DB = (() => {
  const META = ['items', 'lists'];
  const mem = { items: new Map(), lists: new Map() };
  let prefs = {}, etag = '';
  let pend = [], seq = 0, timer = null, flushP = null, syncing = false, lastSync = 0, touched = new Set();
  const urls = new Map();                              // enlaces de reproducción ya pedidos (solo en memoria)

  /* Cambios pendientes de subir */
  function queue(op, store, id) {
    pend = pend.filter(x => op === 'prefs' ? x.op !== 'prefs' : !(x.store === store && x.id === id));
    pend.push({ op, store, id, n: Date.now() + '-' + (++seq) });
    if (store) touched.add(store + ':' + id);
    flushSoon();
  }
  function flushSoon() {
    clearTimeout(timer);
    timer = setTimeout(() => flush().catch(() => {}), pend.length && pend.every(x => x.op === 'prefs') ? 3000 : 800);
  }
  function flush() {
    if (!flushP) flushP = doFlush().finally(() => { flushP = null; });
    return flushP;
  }
  /* Sube todos los cambios pendientes de una sola vez */
  async function doFlush() {
    if (!Cloud.hasSession() || !pend.length) return;
    const q = pend.slice();
    const patch = { items: { put: [], del: [] }, lists: { put: [], del: [] } };
    const rest = [], sent = [], files = [];
    for (const x of q) {
      try {
        if (x.op === 'prefs') patch.prefs = { ...prefs };
        else if (x.op === 'put') {
          const v = mem[x.store].get(x.id);
          if (!v) continue;                                        // ya no existe: nada que subir
          if (x.store === 'items' && v.cover && !v.coverKey) {     // primero la imagen en Backblaze, luego la fila
            await Cloud.uploadCover(v.id, v.cover);
            v.coverKey = 'cov-' + v.id;
          }
          patch[x.store].put.push(x.store === 'items' ? (({ cover, ...r }) => r)(v) : v);   // la imagen nunca va en la biblioteca
        } else {
          patch[x.store].del.push(x.id);
          if (x.store === 'items') files.push(x.id, 'cov-' + x.id);
        }
        sent.push(x);
      } catch (e) { rest.push(x); }
    }
    if (sent.length) {
      try {
        const res = await Cloud.pushPatch(patch, etag);
        /* El Worker devuelve el ETag nuevo y el ETag sobre el que aplicó el cambio. Si coinciden,
           la biblioteca en memoria ya es la de la nube: se adopta el ETag y la próxima
           sincronización no vuelve a descargar el JSON entero (ahorra datos y peticiones a Backblaze). */
        if (res && res.etag && res.base === etag) etag = res.etag;
        for (const k of files) await Cloud.removeFile(k).catch(e => { if (e.status !== 404 && e.status !== 400) throw e; });
      } catch (e) { rest.push(...sent); }
    }
    const fresh = pend.filter(c => !q.some(y => y.n === c.n));                 // encolado mientras se subía
    const keepOld = rest.filter(r => !fresh.some(f => f.op === r.op && f.store === r.store && f.id === r.id));
    pend = [...keepOld, ...fresh];
    if (fresh.length) flushSoon();
    else if (rest.length) { setTimeout(flushSoon, 15000); if (!Cloud.hasSession()) setTimeout(() => runSync(true), 0); }   // reintento; si la sesión caducó, pide la contraseña
  }

  /* Trae la biblioteca de la nube y deja la memoria igual. Devuelve false si no cambió nada */
  async function pull() {
    touched = new Set();
    const lib = await Cloud.pullLibrary(etag);
    if (lib.same) return false;
    const busy = k => touched.has(k) || pend.some(x => x.store + ':' + x.id === k);   // cambios míos que aún no se han subido
    for (const store of META) {
      const rows = Object.values(lib[store] || {});
      const inCloud = new Set(rows.map(r => r.id));
      for (const r of rows) {
        if (busy(store + ':' + r.id)) continue;
        const prev = mem[store].get(r.id);
        mem[store].set(r.id, store === 'items' && prev && prev.cover && prev.coverKey === r.coverKey ? { ...r, cover: prev.cover } : r);
      }
      for (const id of [...mem[store].keys()]) if (!inCloud.has(id) && !busy(store + ':' + id)) mem[store].delete(id);   // se borró desde otro dispositivo
    }
    if (!pend.some(x => x.op === 'prefs')) prefs = lib.prefs || {};
    etag = lib.etag || '';
    return true;
  }
  /* 'ok' (hay cambios) | 'same' | 'busy' | 'fail' */
  async function sync() {
    if (syncing) return 'busy';
    if (!Cloud.hasSession()) return 'fail';
    syncing = true;
    try { await flush(); const changed = await pull(); lastSync = Date.now(); return changed ? 'ok' : 'same'; }
    catch (e) { console.warn('Sincronización fallida', e); return 'fail'; }
    finally { syncing = false; }
  }

  async function signMany(ids, fresh) {
    const out = {}, todo = [];
    for (const id of ids) {
      const c = urls.get(id);
      if (c && !fresh && c.until > Date.now()) out[id] = c.url; else todo.push(id);
    }
    for (let i = 0; i < todo.length; i += 60) {
      const got = await Cloud.signedUrls(todo.slice(i, i + 60));
      for (const [id, url] of Object.entries(got)) { urls.set(id, { url, until: Date.now() + 5 * 3600e3 }); out[id] = url; }
    }
    return out;
  }

  return {
    load: async () => { await pull(); lastSync = Date.now(); },     // primera descarga (lanza error si falla)
    all: async s => [...mem[s].values()],
    get: async (s, k) => s === 'settings' ? prefs : mem[s].get(k),
    async streamUrl(id, fresh = false) {
      const c = urls.get(id);
      if (c && !fresh && c.until > Date.now()) return c.url;
      const url = await Cloud.signedUrl(id);
      urls.set(id, { url, until: Date.now() + 5 * 3600e3 });
      return url;
    },
    streamUrls: (ids, fresh = false) => signMany(ids, fresh),
    warm: ids => signMany(ids.filter(Boolean), false).catch(() => {}),   // deja listos los enlaces de las siguientes canciones
    async put(s, v) {
      if (s === 'files') { await Cloud.uploadFile(v.id, v.blob, v.onProgress); return; }   // el audio va directo a la nube
      if (s === 'settings') { const { key, ...rest } = v; prefs = { ...prefs, ...rest }; queue('prefs'); return; }
      mem[s].set(v.id, v); queue('put', s, v.id);
    },
    async del(s, k) {
      if (s === 'files') return;                       // el archivo se borra de la nube junto con la canción
      mem[s].delete(k); queue('del', s, k);
    },
    sync,
    lastSync: () => lastSync,
    pending: () => pend.length,
  };
})();

/* ============================= 4. TAGS ============================= */
/* Lector de etiquetas sin librerías: título, autor, álbum, pista y carátula.
   · MP3: ID3v2 (v2.2, v2.3, v2.4) e ID3v1
   · FLAC: Vorbis comments + bloque PICTURE
   · OGG / Opus: Vorbis comments (con METADATA_BLOCK_PICTURE o COVERART)
   · M4A / MP4: átomos iTunes (ilst: ©nam, ©ART, ©alb, trkn, covr…)
   · WAV: chunk LIST/INFO y chunk id3 */
const Tags = (() => {
  const latin1 = b => { let s = ''; for (const x of b) s += String.fromCharCode(x); return s; };
  const synch = (b, o) => (b[o] << 21) | (b[o+1] << 14) | (b[o+2] << 7) | b[o+3];
  const u32 = (b, o) => ((b[o] << 24) | (b[o+1] << 16) | (b[o+2] << 8) | b[o+3]) >>> 0;
  const u24 = (b, o) => (b[o] << 16) | (b[o+1] << 8) | b[o+2];
  const u32le = (b, o) => (b[o] | (b[o+1] << 8) | (b[o+2] << 16) | (b[o+3] << 24)) >>> 0;
  const clean = s => String(s ?? '').replace(/\0+$/, '').replace(/\0/g, ' ').trim();
  const utf8 = b => clean(new TextDecoder('utf-8').decode(b));
  function concatBytes(list) {
    let n = 0; for (const a of list) n += a.length;
    const out = new Uint8Array(n); let p = 0;
    for (const a of list) { out.set(a, p); p += a.length; }
    return out;
  }

  function decode(bytes, enc) {
    let label = 'utf-8', b = bytes;
    if (enc === 0) label = 'windows-1252';
    else if (enc === 1) {
      if (b[0] === 0xFE && b[1] === 0xFF) { label = 'utf-16be'; b = b.subarray(2); }
      else if (b[0] === 0xFF && b[1] === 0xFE) { label = 'utf-16le'; b = b.subarray(2); }
      else label = 'utf-16le';
    } else if (enc === 2) label = 'utf-16be';
    return new TextDecoder(label).decode(b).replace(/\0+$/, '').replace(/\0/g, ', ').trim();
  }
  function skipTerm(d, pos, enc) {
    if (enc === 0 || enc === 3) { while (pos < d.length && d[pos] !== 0) pos++; return pos + 1; }
    while (pos + 1 < d.length && !(d[pos] === 0 && d[pos+1] === 0)) pos += 2;
    return pos + 2;
  }
  function deUnsync(b) {
    const o = [];
    for (let i = 0; i < b.length; i++) { o.push(b[i]); if (b[i] === 0xFF && b[i+1] === 0) i++; }
    return Uint8Array.from(o);
  }
  function parsePic(d, v22) {
    const enc = d[0];
    let p = 1;
    if (v22) p += 3; else { while (p < d.length && d[p] !== 0) p++; p++; }
    const type = d[p]; p++;
    p = skipTerm(d, p, enc);
    return { type, data: d.subarray(p) };
  }
  function sniff(d) {
    if (d[0] === 0xFF && d[1] === 0xD8) return 'image/jpeg';
    if (d[0] === 0x89 && d[1] === 0x50) return 'image/png';
    if (d[0] === 0x47 && d[1] === 0x49) return 'image/gif';
    if (d[0] === 0x52 && d[1] === 0x49) return 'image/webp';
    return 'image/jpeg';
  }
  function parseV2(buf) {
    const ver = buf[3], flags = buf[5];
    let b = buf.subarray(0, Math.min(10 + synch(buf, 6), buf.length));
    if ((flags & 0x80) && ver < 4) b = deUnsync(b);
    let pos = 10;
    if (flags & 0x40) pos += ver === 4 ? synch(b, 10) : 4 + u32(b, 10);
    const v22 = ver === 2, hdr = v22 ? 6 : 10, out = {};
    while (pos + hdr <= b.length) {
      if (b[pos] === 0) break;
      const id = latin1(b.subarray(pos, pos + (v22 ? 3 : 4)));
      const size = v22 ? u24(b, pos + 3) : (ver === 4 ? synch(b, pos + 4) : u32(b, pos + 4));
      const ff = v22 ? 0 : b[pos + 9];
      const start = pos + hdr, end = start + size;
      if (size <= 0 || end > b.length) break;
      pos = end;
      if ((ver === 4 && (ff & 0x0C)) || (ver === 3 && (ff & 0xC0))) continue;   // comprimido/cifrado: se omite
      let d = b.subarray(start, end);
      if (ver === 4 && (ff & 0x01)) d = d.subarray(4);
      try {
        if (id === 'TIT2' || id === 'TT2') out.title = decode(d.subarray(1), d[0]);
        else if (id === 'TPE1' || id === 'TP1') out.artist = decode(d.subarray(1), d[0]);
        else if (id === 'TPE2' || id === 'TP2') out.albumArtist = decode(d.subarray(1), d[0]);
        else if (id === 'TALB' || id === 'TAL') out.album = decode(d.subarray(1), d[0]);
        else if (id === 'TRCK' || id === 'TRK') out.track = parseInt(decode(d.subarray(1), d[0]), 10) || 0;
        else if (id === 'APIC' || id === 'PIC') {
          const pic = parsePic(d, v22);
          if (pic.data.length > 20 && (!out.pic || pic.type === 3)) out.pic = pic;
        }
      } catch (e) { /* frame dañado: se ignora */ }
    }
    return out;
  }
  async function readV1(file) {
    if (file.size < 128) return null;
    const b = new Uint8Array(await file.slice(file.size - 128).arrayBuffer());
    if (b[0] !== 0x54 || b[1] !== 0x41 || b[2] !== 0x47) return null;
    const s = (o, l) => new TextDecoder('windows-1252').decode(b.subarray(o, o + l)).replace(/\0[\s\S]*$/, '').trim();
    return { title: s(3, 30), artist: s(33, 30), album: s(63, 30) };
  }

  /* ---- Vorbis comments (FLAC, OGG, Opus) ---- */
  function parseVorbis(d) {
    const list = [];
    let p = 0;
    if (d.length < 8) return list;
    const vlen = u32le(d, p); p += 4;
    if (p + vlen + 4 > d.length) return list;
    p += vlen;
    const n = u32le(d, p); p += 4;
    for (let i = 0; i < n && p + 4 <= d.length; i++) {
      const len = u32le(d, p); p += 4;
      if (p + len > d.length) break;
      const s = utf8(d.subarray(p, p + len));
      p += len;
      const eq = s.indexOf('=');
      if (eq > 0) list.push([s.slice(0, eq).trim().toUpperCase(), s.slice(eq + 1).trim()]);
    }
    return list;
  }
  /* Bloque PICTURE de FLAC (el mismo formato que va en base64 en METADATA_BLOCK_PICTURE) */
  function parsePictureBlock(d) {
    if (d.length < 32) return null;
    let p = 0;
    const type = u32(d, p); p += 4;
    const mlen = u32(d, p); p += 4;
    if (p + mlen > d.length) return null;
    const mime = latin1(d.subarray(p, p + mlen)); p += mlen;
    const dlen = u32(d, p); p += 4;
    if (p + dlen > d.length) return null;
    p += dlen;
    if (p + 20 > d.length) return null;
    p += 16;                       // ancho, alto, profundidad y colores
    const len = u32(d, p); p += 4;
    if (!len || p + len > d.length) return null;
    const data = d.subarray(p, p + len);
    return { type, mime: /^image\//i.test(mime) ? mime.toLowerCase() : sniff(data), data };
  }
  /* Prefiere la portada frontal (tipo 3) si hay varias imágenes */
  const betterPic = (cur, nxt) => (!cur || (nxt.type === 3 && cur.type !== 3)) ? nxt : cur;
  function applyVorbis(r, d) {
    const cs = parseVorbis(d);
    const vals = k => cs.filter(c => c[0] === k).map(c => c[1]).filter(Boolean);
    const title = vals('TITLE')[0], artist = vals('ARTIST'), album = vals('ALBUM')[0], track = vals('TRACKNUMBER')[0];
    if (title) r.title = title;
    if (artist.length) r.artist = artist.join(', ');
    else if (vals('ALBUMARTIST').length) r.artist = vals('ALBUMARTIST').join(', ');
    if (album) r.album = album;
    if (track && !r.track) r.track = parseInt(track, 10) || 0;
    if (r.pic) return;
    const mbp = vals('METADATA_BLOCK_PICTURE'), raw = mbp.length ? mbp : vals('COVERART');
    if (!raw.length) return;
    try {
      const bin = atob(raw.join('').replace(/\s+/g, ''));
      const b = Uint8Array.from(bin, c => c.charCodeAt(0));
      const pic = mbp.length ? parsePictureBlock(b) : (b.length > 20 ? { type: 3, mime: sniff(b), data: b } : null);
      if (pic) r.pic = betterPic(r.pic, pic);
    } catch (e) { /* base64 dañado: se ignora la imagen */ }
  }

  /* ---- FLAC: bloques de metadatos al principio del archivo ---- */
  async function readFlac(file, r, start = 0) {
    let pos = start + 4;                             // salta "fLaC"
    for (let guard = 0; guard < 256 && pos + 4 <= file.size; guard++) {
      const h = new Uint8Array(await file.slice(pos, pos + 4).arrayBuffer());
      if (h.length < 4) break;
      const last = (h[0] & 0x80) !== 0, type = h[0] & 0x7F;
      const len = (h[1] << 16) | (h[2] << 8) | h[3];
      pos += 4;
      if (pos + len > file.size) break;
      if ((type === 4 || type === 6) && len <= 24 * 1024 * 1024) {
        const b = new Uint8Array(await file.slice(pos, pos + len).arrayBuffer());
        if (type === 4) applyVorbis(r, b);
        else { const pic = parsePictureBlock(b); if (pic) r.pic = betterPic(r.pic, pic); }
      }
      pos += len;
      if (last) break;
    }
  }

  /* ---- OGG / Opus: el comentario Vorbis va en el segundo paquete ---- */
  function scanOgg(b, r) {
    let p = 0, pkt = [], pktLen = 0;
    const handle = () => {
      const d = pkt.length === 1 ? pkt[0] : concatBytes(pkt);
      pkt = []; pktLen = 0;
      const h = latin1(d.subarray(0, 9));
      if (h.startsWith('OpusTags')) { applyVorbis(r, d.subarray(8)); return true; }
      if (d[0] === 3 && h.startsWith('\x03vorbis')) { applyVorbis(r, d.subarray(7)); return true; }
      return false;
    };
    while (p + 27 <= b.length) {
      if (b[p] !== 0x4F || b[p+1] !== 0x67 || b[p+2] !== 0x67 || b[p+3] !== 0x53) break;   // "OggS"
      const nseg = b[p + 26], table = p + 27, start = table + nseg;
      if (start > b.length) break;
      let end = start;
      for (let i = 0; i < nseg; i++) end += b[table + i];
      if (end > b.length) break;                     // página cortada: hay que leer más
      let q = start;
      for (let i = 0; i < nseg; i++) {
        const lace = b[table + i];
        pkt.push(b.subarray(q, q + lace)); pktLen += lace; q += lace;
        if (lace < 255) {
          if (pktLen > 4 * 1024 * 1024) { pkt = []; pktLen = 0; }   // paquete absurdo: se descarta
          else if (handle()) return true;
        }
      }
      p = end;
    }
    return false;
  }
  async function readOgg(file, r) {
    let size = Math.min(file.size, 128 * 1024);
    for (let attempt = 0; attempt < 2; attempt++) {
      const buf = new Uint8Array(await file.slice(0, size).arrayBuffer());
      if (scanOgg(buf, r) || size >= file.size) break;
      size = Math.min(file.size, 1024 * 1024);       // comentario más lejos: leer hasta 1 MB
    }
  }

  /* ---- MP4 / M4A: átomos ISO BMFF (moov → udta → meta → ilst) ---- */
  function atoms(b, start = 0, end = b.length) {
    const out = [];
    let p = start;
    while (p + 8 <= end) {
      const dv = new DataView(b.buffer, b.byteOffset + p, Math.min(16, end - p));
      let size = dv.getUint32(0), hdr = 8;
      const type = latin1(b.subarray(p + 4, p + 8));
      if (size === 1) {
        if (p + 16 > end) break;
        size = dv.getUint32(8) * 4294967296 + dv.getUint32(12); hdr = 16;
      } else if (size === 0) size = end - p;
      if (size < hdr || p + size > end) break;
      out.push({ type, body: b.subarray(p + hdr, p + size) });
      p += size;
    }
    return out;
  }
  function findIlst(b, depth = 0) {
    for (const a of atoms(b)) {
      if (a.type === 'ilst') return a.body;
      if (depth < 4 && (a.type === 'meta' || a.type === 'udta' || a.type === 'moov')) {
        let inner = a.body;
        if (a.type === 'meta' && inner.length > 4 && atoms(inner, 4).length) inner = inner.subarray(4);   // caja "full": 4 bytes de versión/marcas
        const found = findIlst(inner, depth + 1);
        if (found) return found;
      }
    }
    return null;
  }
  async function readMp4(file, r) {
    let pos = 0, moov = null;
    for (let guard = 0; guard < 128 && pos + 8 <= file.size; guard++) {
      const h = new Uint8Array(await file.slice(pos, pos + 16).arrayBuffer());
      const dv = new DataView(h.buffer);
      let size = dv.getUint32(0), hdr = 8;
      const type = latin1(h.subarray(4, 8));
      if (size === 1) { if (h.length < 16) break; size = dv.getUint32(8) * 4294967296 + dv.getUint32(12); hdr = 16; }
      else if (size === 0) size = file.size - pos;
      if (size < hdr) break;
      if (type === 'moov') {
        const end = Math.min(pos + size, pos + hdr + 32 * 1024 * 1024);    // no lee el mdat (audio)
        moov = new Uint8Array(await file.slice(pos + hdr, end).arrayBuffer());
        break;
      }
      pos += size;
    }
    if (!moov) return;
    const ilst = findIlst(moov);
    if (!ilst) return;
    let albumArtist = '';
    for (const item of atoms(ilst)) {
      const key = item.type;
      for (const d of atoms(item.body)) {
        if (d.type !== 'data' || d.body.length < 8) continue;
        const dtype = d.body[3], payload = d.body.subarray(8);
        if (key === 'trkn') {
          if (!r.track && payload.length >= 4) r.track = (payload[2] << 8) | payload[3];
        } else if (key === 'covr') {
          if (!r.pic && payload.length > 20) r.pic = { type: 3, mime: dtype === 14 ? 'image/png' : sniff(payload), data: payload };
        } else if (key === '\xA9nam' || key === '\xA9ART' || key === '\xA9alb' || key === 'aART') {
          const s = clean(new TextDecoder(dtype === 2 ? 'utf-16be' : 'utf-8').decode(payload));
          if (!s) continue;
          if (key === '\xA9nam' && !r.title) r.title = s;
          else if (key === '\xA9ART' && !r.artist) r.artist = s;
          else if (key === '\xA9alb' && !r.album) r.album = s;
          else if (key === 'aART' && !albumArtist) albumArtist = s;
        }
      }
    }
    if (!r.artist && albumArtist) r.artist = albumArtist;
  }

  /* ---- WAV: chunk LIST/INFO y chunk id3 ---- */
  async function readWav(file, r) {
    let pos = 12;                                    // salta "RIFF" + tamaño + "WAVE"
    for (let guard = 0; guard < 1024 && pos + 8 <= file.size; guard++) {
      const h = new Uint8Array(await file.slice(pos, pos + 8).arrayBuffer());
      if (h.length < 8) break;
      const id = latin1(h.subarray(0, 4)), size = u32le(h, 4), start = pos + 8;
      if (id === 'LIST' && size >= 4 && size <= 8 * 1024 * 1024 && start + size <= file.size) {
        const b = new Uint8Array(await file.slice(start, start + size).arrayBuffer());
        if (latin1(b.subarray(0, 4)) === 'INFO') {
          let p = 4;
          while (p + 8 <= b.length) {
            const sid = latin1(b.subarray(p, p + 4)), slen = u32le(b, p + 4);
            p += 8;
            if (p + slen > b.length) break;
            const v = utf8(b.subarray(p, p + slen));
            p += slen + (slen & 1);
            if (sid === 'INAM' && !r.title) r.title = v;
            else if (sid === 'IART' && !r.artist) r.artist = v;
            else if (sid === 'IPRD' && !r.album) r.album = v;
            else if ((sid === 'ITRK' || sid === 'IPRT') && !r.track) r.track = parseInt(v, 10) || 0;
          }
        }
      } else if ((id === 'id3 ' || id === 'ID3 ') && size > 10 && size <= 16 * 1024 * 1024 && start + size <= file.size) {
        const b = new Uint8Array(await file.slice(start, start + size).arrayBuffer());
        if (b[0] === 0x49 && b[1] === 0x44 && b[2] === 0x33) applyId3(r, b);
      }
      pos = start + size + (size & 1);
    }
  }

  /* Vuelca una etiqueta ID3v2 completa (MP3 o WAV) sobre el resultado */
  function applyId3(r, buf) {
    const t = parseV2(buf);
    if (t.title) r.title = t.title;
    if (t.artist || t.albumArtist) r.artist = t.artist || t.albumArtist;
    if (t.album) r.album = t.album;
    if (t.track) r.track = t.track;
    if (t.pic) r.pic = betterPic(r.pic, { type: t.pic.type, mime: sniff(t.pic.data), data: t.pic.data });
  }

  async function shrinkCover(blob) {
    try {
      const bmp = await createImageBitmap(blob);
      const k = Math.min(1, CONFIG.coverMaxPx / Math.max(bmp.width, bmp.height));
      const c = document.createElement('canvas');
      c.width = Math.max(1, Math.round(bmp.width * k)); c.height = Math.max(1, Math.round(bmp.height * k));
      c.getContext('2d').drawImage(bmp, 0, 0, c.width, c.height);
      const out = await new Promise(r => c.toBlob(x => r(x || blob), 'image/jpeg', 0.85));
      return await readAsDataURL(out);
    } catch (e) { return await readAsDataURL(blob); }
  }
  /* Devuelve { title, artist, album, track, cover(data URL | null) } */
  async function read(file) {
    const r = { title: '', artist: '', album: '', track: 0, cover: null };
    try {
      const head = new Uint8Array(await file.slice(0, 12).arrayBuffer());
      const tag = latin1(head.subarray(0, 4));
      if (latin1(head.subarray(0, 3)) === 'ID3' && head.length >= 10) {
        const size = 10 + synch(head, 6);
        const buf = new Uint8Array(await file.slice(0, Math.min(file.size, size)).arrayBuffer());
        applyId3(r, buf);
        let next = null;
        if (size + 4 <= file.size) next = new Uint8Array(await file.slice(size, size + 4).arrayBuffer());
        if (next && latin1(next) === 'fLaC') await readFlac(file, r, size);     // FLAC con etiqueta ID3 delante
        else if (!r.title || !r.artist) {
          const v1 = await readV1(file);
          if (v1) { r.title = r.title || v1.title; r.artist = r.artist || v1.artist; r.album = r.album || v1.album; }
        }
      } else if (tag === 'fLaC') {
        await readFlac(file, r);
      } else if (tag === 'OggS') {
        await readOgg(file, r);
      } else if (tag === 'RIFF' && latin1(head.subarray(8, 12)) === 'WAVE') {
        await readWav(file, r);
      } else if (['ftyp', 'moov', 'mdat', 'free', 'skip', 'wide'].includes(latin1(head.subarray(4, 8)))) {
        await readMp4(file, r);
      } else {
        const v1 = await readV1(file);
        if (v1) { r.title = v1.title; r.artist = v1.artist; r.album = v1.album; }
      }
    } catch (e) { console.warn('Datos del archivo no legibles', e); }
    if (r.pic) {
      try { r.cover = await shrinkCover(new Blob([r.pic.data], { type: r.pic.mime || sniff(r.pic.data) })); } catch (e) {}
      delete r.pic;
    }
    return r;
  }
  return { read };
})();

/* ============================ 5. STATE ============================= */
const state = {
  items: new Map(),                 // id -> { id, title, artist, album, duration, cover, fav, added, size, sig }
  lists: [],                        // { id, name, ids[], created }
  view: { type: 'library', id: null },   // library | favorites | list
  query: '', sort: 'added',
  queue: [], order: [], pos: -1,    // cola base, orden real (con aleatorio / arrastre) y posición
  source: { type: 'library', id: null, sort: 'added' },   // de dónde salió la cola
  temp: new Set(),                  // ids añadidos a la cola de forma temporal (búsqueda)
  selected: new Set(),              // ids marcados para acciones múltiples
  selecting: false,                 // modo selección múltiple activo
  lastSel: null,                    // último id marcado (para selección por rangos con Shift)
  expanded: false,                  // ventana de reproducción desplegada
  currentId: null, currentBlob: null, currentUrl: null,
  shuffle: false, repeat: 'off',    // off | all | one
};
const audio = new Audio();
audio.preload = 'metadata';          // solo metadatos hasta que se pulsa reproducir; el audio se oye por streaming sin descargar el archivo entero
let playToken = 0, errorStreak = 0, triedData = false, scrubbing = false;

/* =========================== 6. PLAYER ============================= */
function buildOrder(startId) {
  const ids = [...state.queue];
  if (state.shuffle) {
    shuffleArray(ids);
    const i = ids.indexOf(startId);
    if (i > 0) { ids.splice(i, 1); ids.unshift(startId); }
    state.pos = ids.length ? 0 : -1;
  } else {
    state.pos = Math.max(0, ids.indexOf(startId));
  }
  state.order = ids;
}
/* ---- Cola de reproducción (estilo Lark Player) ----
   · Elegir algo en una vista distinta a la de la cola → se genera una cola nueva con TODA esa vista
     (en orden, o mezclada si el aleatorio está activo).
   · Elegir algo en la misma vista, o desde una búsqueda → NO se crea otra cola: se salta a ese elemento
     (si no estaba en la cola, se inserta como temporal justo después del actual). */
const viewSource = () => { const v = state.view; return v.type === 'albums' ? { type: 'library', id: null } : { type: v.type, id: v.id }; };
const sameSource = () => { const s = state.source, v = viewSource(); return s.type === v.type && (s.id || null) === (v.id || null) && s.sort === state.sort; };

function startQueue(ids, source, startId) {
  state.queue = [...ids];
  if (!state.queue.includes(startId)) state.queue.push(startId);
  state.source = { ...source, sort: source.sort ?? state.sort };
  state.temp.clear();
  buildOrder(startId);
  refreshQueue();
  playId(startId);
}
function jumpTo(i) { state.pos = i; playId(state.order[i]); }
function insertNext(id) {
  const at = state.pos + 1;
  state.order.splice(at, 0, id);
  const qi = state.queue.indexOf(state.currentId);
  state.queue.splice(qi < 0 ? state.queue.length : qi + 1, 0, id);
  state.temp.add(id);
  state.pos = at;
  refreshQueue();
  playId(id);
}
/* Buscar + play de algo que ya está en la cola: se saca de su sitio y pasa a sonar justo después del actual */
function moveNext(id) {
  const from = state.order.indexOf(id);
  if (from < 0) return insertNext(id);
  state.order.splice(from, 1);
  if (from < state.pos) state.pos--;
  const at = state.pos + 1;
  state.order.splice(at, 0, id);
  state.queue = state.queue.filter(x => x !== id);
  const qi = state.queue.indexOf(state.currentId);
  state.queue.splice(qi < 0 ? state.queue.length : qi + 1, 0, id);
  state.pos = at;
  refreshQueue();
  playId(id);
}
function playFromView(id, force = false) {
  const idx = state.order.indexOf(id);
  const searching = !!state.query.trim();
  if (!force && state.order.length) {
    if (idx >= 0 && searching) return moveNext(id);
    if (idx >= 0 && sameSource()) return jumpTo(idx);
    if (idx < 0 && searching) return insertNext(id);
  }
  startQueue(visibleItems(false).map(i => i.id), viewSource(), id);
}
/* Un elemento al azar de toda la biblioteca; deja el aleatorio activado para lo que sigue */
function playRandom() {
  const all = [...state.items.values()].sort((a, b) => b.added - a.added);
  if (!all.length) { toast('La biblioteca está vacía'); return; }
  state.shuffle = true; savePrefs(); updateModes();
  const pick = all[Math.floor(Math.random() * all.length)];
  startQueue(all.map(i => i.id), { type: 'library', id: null, sort: 'added' }, pick.id);
}
async function loadSource(url) {
  state.currentUrl = url;
  audio.src = url;
  try { await audio.play(); } catch (e) { /* el navegador pidió interacción: queda en pausa */ }
}
async function playId(id) {
  const item = state.items.get(id);
  if (!item) return;
  const token = ++playToken;
  let url = null;
  try { url = await DB.streamUrl(id); } catch (e) { console.warn(e); }
  if (token !== playToken) return;
  if (!url) { toast('No se puede reproducir: revisa tu conexión'); return; }
  state.currentId = id; triedData = false;
  updateNowPlaying(); markPlaying(); setMediaSession(item); markQueue();
  await loadSource(url);
  DB.warm(state.order.slice(state.pos + 1, state.pos + 3));
}
function step(dir, auto = false) {
  if (!state.order.length) return;
  if (auto && state.repeat === 'one') { audio.currentTime = 0; audio.play().catch(() => {}); return; }
  let p = state.pos + dir;
  if (p >= state.order.length) {
    if (state.repeat === 'all' || !auto) { if (state.shuffle) shuffleArray(state.order); p = 0; refreshQueue(); }
    else { audio.pause(); audio.currentTime = 0; return; }
  }
  if (p < 0) p = state.order.length - 1;
  state.pos = p;
  playId(state.order[p]);
}
function prev() { if (audio.currentTime > 3) audio.currentTime = 0; else step(-1); }
function togglePlay() {
  if (!state.currentId) {
    const first = visibleItems()[0];
    if (first) playFromView(first.id);
    return;
  }
  if (audio.paused) audio.play().catch(() => {}); else audio.pause();
}
function toggleShuffle() {
  state.shuffle = !state.shuffle;
  if (state.queue.length) { buildOrder(state.currentId); refreshQueue(); }
  savePrefs(); updateModes();
}
function cycleRepeat() {
  state.repeat = ({ off: 'all', all: 'one', one: 'off' })[state.repeat];
  savePrefs(); updateModes();
}
function stopPlayback() {
  playToken++;
  audio.pause(); audio.removeAttribute('src'); audio.load();
  if (state.currentUrl && state.currentUrl.startsWith('blob:')) URL.revokeObjectURL(state.currentUrl);
  state.currentId = null; state.currentBlob = null; state.currentUrl = null;
  updateNowPlaying(); markPlaying(); updateTimes();
}
function setMediaSession(item) {
  if (!('mediaSession' in navigator)) return;
  try {
    navigator.mediaSession.metadata = new MediaMetadata({
      title: item.title, artist: item.artist || '', album: item.album || '',
      artwork: coverSrc(item) ? [{ src: coverSrc(item), sizes: '512x512', type: 'image/jpeg' }] : [],
    });
  } catch (e) {}
}
function savePrefs() {
  DB.put('settings', { key: 'prefs', volume: audio.volume, shuffle: state.shuffle, repeat: state.repeat, head: $('#head').classList.contains('collapsed') }).catch(() => {});
}

/* ========================== 7. LIBRARY ============================= */
function getList(id) { return state.lists.find(l => l.id === id); }
function saveList(l) { return DB.put('lists', l); }

const albumKey = a => String(a || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').trim().toLowerCase();

/* Álbumes automáticos: se agrupan los elementos que comparten el campo Álbum */
function getAlbums() {
  const map = new Map();
  for (const it of state.items.values()) {
    const k = albumKey(it.album); if (!k) continue;
    let a = map.get(k);
    if (!a) { a = { key: k, name: it.album.trim(), ids: [], artists: new Map(), coverItem: null, duration: 0 }; map.set(k, a); }
    a.ids.push(it.id); a.duration += it.duration || 0;
    if (!a.coverItem && (it.cover || it.coverKey)) a.coverItem = it;
    const ar = (it.artist || '').trim(); if (ar) a.artists.set(ar, (a.artists.get(ar) || 0) + 1);
  }
  return [...map.values()].map(a => {
    const top = [...a.artists.entries()].sort((x, y) => y[1] - x[1])[0];
    a.artist = !top ? '' : (top[1] / a.ids.length >= 0.5 ? top[0] : 'Varios autores');
    return a;
  }).sort((x, y) => collator.compare(x.name, y.name));
}
const getAlbum = key => getAlbums().find(a => a.key === key);

function visibleItems(withQuery = true) {
  const v = state.view;
  let arr;
  if (v.type === 'library' || v.type === 'albums') arr = [...state.items.values()];
  else if (v.type === 'favorites') arr = [...state.items.values()].filter(i => i.fav);
  else if (v.type === 'album') arr = [...state.items.values()].filter(i => albumKey(i.album) === v.id);
  else arr = (getList(v.id)?.ids || []).map(id => state.items.get(id)).filter(Boolean);
  const q = state.query.trim().toLowerCase();
  if (withQuery && q) arr = arr.filter(i => `${i.title} ${i.artist} ${i.album}`.toLowerCase().includes(q));
  const s = state.sort;
  if (s === 'added') arr.sort((a, b) => b.added - a.added);
  else if (s === 'track') arr.sort((a, b) => (a.track || 1e6) - (b.track || 1e6) || collator.compare(a.title, b.title));
  else if (s === 'title') arr.sort((a, b) => collator.compare(a.title, b.title));
  else if (s === 'artist') arr.sort((a, b) => collator.compare(a.artist || '\uffff', b.artist || '\uffff') || collator.compare(a.title, b.title));
  return arr;
}

/* Duración del audio leyendo solo los metadatos (sin descargar el archivo).
   Se resuelve una sola vez, limpia el temporizador y libera el elemento; si el
   formato no se puede leer, devuelve 0 a los 4 s en lugar de esperar 8 s. */
function getDuration(blob) {
  return new Promise(res => {
    const a = new Audio(), u = URL.createObjectURL(blob);
    let settled = false, timer = 0;
    const done = d => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      a.onloadedmetadata = a.ondurationchange = a.onerror = null;
      a.removeAttribute('src'); try { a.load(); } catch (e) {}
      URL.revokeObjectURL(u);
      res(isFinite(d) && d > 0 ? d : 0);
    };
    timer = setTimeout(() => done(0), 4000);
    a.preload = 'metadata';
    a.muted = true;
    a.onloadedmetadata = () => done(a.duration);
    a.ondurationchange = () => { if (isFinite(a.duration) && a.duration > 0) done(a.duration); };
    a.onerror = () => done(0);
    a.src = u;
  });
}

let importRunning = false;
function fmtGB(bytes) {
  const gb = Math.max(0, bytes || 0) / 1e9;
  return `${gb.toFixed(gb >= 1 ? 2 : 3)} GB`;
}
function fmtEta(sec) {
  if (!isFinite(sec) || sec < 0) return '—';
  sec = Math.ceil(sec);
  if (sec < 60) return `${sec} s`;
  const m = Math.floor(sec / 60), s = sec % 60;
  if (m < 60) return `${m} min ${pad(s)} s`;
  const h = Math.floor(m / 60), mm = m % 60;
  return `${h} h ${pad(mm)} min`;
}

async function importFiles(fileList) {
  if (importRunning) { toast('Ya se están añadiendo archivos. Espera a que termine.'); return; }
  const files = [...fileList].filter(f => /^audio\//.test(f.type) || /\.(mp3|m4a|aac|ogg|oga|opus|wav|flac|weba)$/i.test(f.name));
  if (!files.length) { toast('Esos archivos no se pueden añadir'); return; }
  importRunning = true;

  const maxB = CONFIG.maxFileMB * 1024 * 1024;
  const known = new Set([...state.items.values()].map(i => i.sig));
  let ok = 0, dup = 0, fail = 0, lastErr = '';
  const entries = files.map(f => {
    const e = { file: f, sig: `${f.name}|${f.size}|${f.lastModified}`, size: f.size, skip: false, cls: 'queued', text: 'En cola', ref: null };
    if (known.has(e.sig)) { e.skip = true; e.cls = 'dup'; e.text = 'Ya estaba'; dup++; }
    else if (f.size > maxB) { e.skip = true; e.cls = 'error'; e.text = `Supera ${CONFIG.maxFileMB} MB`; fail++; lastErr = `máx. ${CONFIG.maxFileMB} MB por archivo`; }
    else known.add(e.sig);
    return e;
  });
  const planned = entries.filter(e => !e.skip);
  const totalBytes = planned.reduce((s, e) => s + e.size, 0);

  /* --- Panel de progreso de la importación --- */
  const dlg = $('#importDlg'), listEl = $('#impList'), fillEl = $('#impFill'), barEl = $('#impBar');
  const pctEl = $('#impPct'), sumEl = $('#impSummary'), bytesEl = $('#impBytes'), leftEl = $('#impLeft'), etaEl = $('#impEta'), closeBtn = $('#impClose');
  $('#impTitle').textContent = 'Añadiendo archivos';
  listEl.innerHTML = '';
  entries.forEach(e => {
    const el = document.createElement('div');
    el.className = 'imp-row ' + e.cls;
    el.setAttribute('role', 'listitem');
    const nm = document.createElement('span'); nm.className = 'imp-name'; nm.textContent = e.file.name; nm.title = e.file.name;
    const sz = document.createElement('span'); sz.className = 'imp-size'; sz.textContent = fmtGB(e.size);
    const st = document.createElement('span'); st.className = 'imp-status'; st.textContent = e.text; st.title = e.text;
    el.append(nm, sz, st);
    listEl.append(el);
    e.ref = { el, st };
  });
  listEl.scrollTop = 0;
  dlg.oncancel = ev => { if (importRunning) ev.preventDefault(); };
  closeBtn.disabled = true;
  closeBtn.onclick = () => dlg.close();
  if (!dlg.open) dlg.showModal();

  const setRow = (e, cls, text) => {
    e.ref.el.className = 'imp-row ' + cls;
    e.ref.st.textContent = text; e.ref.st.title = text;
  };
  let finished = entries.filter(e => e.skip).length;
  let processed = 0, currentLoaded = 0;
  const startedAt = performance.now();
  const renderProgress = () => {
    const cur = Math.min(totalBytes, processed + currentLoaded);
    const pct = totalBytes ? Math.min(100, (cur / totalBytes) * 100) : (finished >= entries.length ? 100 : 0);
    const pctRound = Math.round(pct);
    pctEl.textContent = pctRound + '%';
    fillEl.style.width = pct.toFixed(1) + '%';
    barEl.setAttribute('aria-valuenow', String(pctRound));
    barEl.setAttribute('aria-valuetext', pctRound + '%');
    bytesEl.textContent = `${fmtGB(cur)} de ${fmtGB(totalBytes)}`;
    leftEl.textContent = `faltan ${fmtGB(Math.max(0, totalBytes - cur))}`;
    sumEl.textContent = `${finished} de ${entries.length} archivos`;
    const elapsed = Math.max(0, (performance.now() - startedAt) / 1000);
    if (finished >= entries.length) etaEl.textContent = totalBytes ? `Tiempo total: ${fmtEta(elapsed)}` : 'Nada que subir';
    else if (cur <= 0) etaEl.textContent = 'Tiempo restante aprox.: calculando…';
    else {
      const speed = cur / Math.max(elapsed, 0.001);
      etaEl.textContent = `Tiempo restante aprox.: ${fmtEta((totalBytes - cur) / speed)}`;
    }
  };
  renderProgress();
  const progressTimer = setInterval(renderProgress, 500);

  let summary = '';
  try {
    for (const e of planned) {
      const f = e.file;
      currentLoaded = 0;
      setRow(e, 'reading', 'Leyendo datos…');
      try {
        const blob = new Blob([f], { type: mimeFor(f.name, f.type) });
        const [meta, duration] = await Promise.all([Tags.read(f), getDuration(blob)]);
        const base = f.name.replace(/\.[^.]+$/, '').replace(/_/g, ' ').trim();
        if (!meta.title) {
          const m = base.match(/^(.+?)\s+-\s+(.+)$/);
          if (m && !meta.artist) { meta.artist = m[1].trim(); meta.title = m[2].trim(); } else meta.title = base;
        }
        const item = { id: uid(), title: meta.title, artist: meta.artist, album: meta.album, track: meta.track || 0, duration, cover: meta.cover, fav: false, added: Date.now() + ok, size: f.size, sig: e.sig };
        setRow(e, 'uploading', 'Subiendo…');
        await DB.put('files', {
          id: item.id, blob,
          onProgress: loaded => {
            currentLoaded = Math.min(f.size, loaded);
            const p = f.size ? Math.min(100, Math.round((currentLoaded / f.size) * 100)) : 0;
            setRow(e, 'uploading', p >= 100 ? 'Guardando…' : `Subiendo ${p}%`);
            renderProgress();
          },
        });
        await DB.put('items', item);
        state.items.set(item.id, item);
        setRow(e, 'done', 'Añadido');
        ok++;
        if (ok % 4 === 0) { renderNav(); renderMain(); }
      } catch (err) {
        fail++; lastErr = err.message || String(err);
        setRow(e, 'error', `Error: ${lastErr.length > 70 ? lastErr.slice(0, 70) + '…' : lastErr}`);
        console.error(err);
      } finally {
        processed += f.size;
        currentLoaded = 0;
        finished++;
        renderProgress();
      }
    }
  } finally {
    clearInterval(progressTimer);
    renderProgress();
    importRunning = false;
    closeBtn.disabled = false;
    $('#impTitle').textContent = 'Importación terminada';
    const parts = [];
    if (ok) parts.push(`${ok} ${ok === 1 ? 'añadido' : 'añadidos'}`);
    if (dup) parts.push(`${dup} ya ${dup === 1 ? 'estaba' : 'estaban'}`);
    if (fail) parts.push(`${fail} con error${lastErr ? ' (' + lastErr.slice(0, 80) + ')' : ''}`);
    summary = parts.join(', ');
    sumEl.textContent = summary || 'Sin cambios';
    sumEl.title = summary;
  }
  renderNav(); renderMain();
  toast(summary || 'Sin cambios', fail ? 6000 : 2800);
}

async function toggleFav(id) {
  const it = state.items.get(id); if (!it) return;
  it.fav = !it.fav;
  await DB.put('items', it);
  renderNav(); renderRows();
}

async function deleteItems(ids) {
  const set = new Set(ids.filter(id => state.items.has(id)));
  if (!set.size) return;
  const text = set.size === 1
    ? `«${state.items.get([...set][0]).title}» se quitará de la biblioteca y de todas las listas.`
    : `Se quitarán ${set.size} canciones de la biblioteca y de todas las listas.`;
  const ok = await ask({ title: 'Eliminar de la biblioteca', text, ok: 'Eliminar' });
  if (!ok) return;
  if (state.currentId && set.has(state.currentId)) stopPlayback();
  for (const id of set) { state.items.delete(id); state.selected.delete(id); await DB.del('items', id); await DB.del('files', id); }
  for (const l of state.lists) if (l.ids.some(x => set.has(x))) { l.ids = l.ids.filter(x => !set.has(x)); await saveList(l); }
  state.queue = state.queue.filter(x => !set.has(x));
  state.order = state.order.filter(x => !set.has(x));
  state.pos = Math.max(0, state.order.indexOf(state.currentId));
  for (const id of set) state.temp.delete(id);
  refreshQueue();
  renderNav(); renderMain();
}
const deleteItem = id => deleteItems([id]);

async function newList(itemIds) {
  const ids = Array.isArray(itemIds) ? itemIds : itemIds ? [itemIds] : [];
  const name = await ask({ title: 'Nueva lista', input: '', placeholder: 'Nombre de la lista', ok: 'Crear' });
  if (!name) return null;
  const l = { id: uid(), name, ids, created: Date.now() };
  state.lists.push(l);
  await saveList(l);
  renderNav(); if (state.view.type === 'list') renderMain();
  toast(ids.length ? `${ids.length} añadido${ids.length === 1 ? '' : 's'} a «${name}»` : `Lista «${name}» creada`);
  return l;
}
async function renameList() {
  const l = getList(state.view.id); if (!l) return;
  const name = await ask({ title: 'Renombrar lista', input: l.name, ok: 'Guardar' });
  if (!name) return;
  l.name = name; await saveList(l); renderNav(); renderMain();
}
async function deleteList() {
  const l = getList(state.view.id); if (!l) return;
  const ok = await ask({ title: 'Eliminar lista', text: `Se eliminará «${l.name}». Los archivos seguirán en la biblioteca.`, ok: 'Eliminar' });
  if (!ok) return;
  state.lists = state.lists.filter(x => x.id !== l.id);
  await DB.del('lists', l.id);
  setSelectMode(false);
  setView('library');
}
async function addToList(listId, itemIds) {
  const l = getList(listId);
  const ids = Array.isArray(itemIds) ? itemIds : itemIds ? [itemIds] : [];
  if (!l || !ids.length) return;
  let added = 0;
  for (const id of ids) if (!l.ids.includes(id)) { l.ids.push(id); added++; }
  if (!added) { toast('Ya están en esa lista'); return; }
  await saveList(l);
  renderNav(); toast(`${added} añadido${added === 1 ? '' : 's'} a «${l.name}»`);
}
async function removeFromList(itemIds) {
  const l = getList(state.view.id); if (!l) return;
  const set = new Set(Array.isArray(itemIds) ? itemIds : [itemIds]);
  l.ids = l.ids.filter(x => !set.has(x)); await saveList(l);
  renderNav(); renderMain();
  updateSelBar();
}

/* ---- Selección múltiple ---- */
const selIds = () => [...state.selected].filter(id => state.items.has(id));
function setSelectMode(on) {
  state.selecting = !!on;
  if (!state.selecting) state.selected.clear();
  $('#app').classList.toggle('selecting', state.selecting);
  const b = $('#selectModeBtn');
  b.setAttribute('aria-pressed', String(state.selecting));
  b.querySelector('.lbl').textContent = state.selecting ? 'Cancelar' : 'Seleccionar';
  $('#selBar').hidden = !state.selecting;
  renderRows();
  updateSelBar();
}
function toggleSel(id, range = false) {
  if (!state.items.has(id)) return;
  if (range && state.lastSel && state.items.has(state.lastSel)) {
    const order = visibleItems().map(i => i.id);
    const a = order.indexOf(state.lastSel), b = order.indexOf(id);
    if (a >= 0 && b >= 0) {
      for (const k of order.slice(Math.min(a, b), Math.max(a, b) + 1)) state.selected.add(k);
    } else state.selected.add(id);
  } else if (state.selected.has(id)) state.selected.delete(id);
  else state.selected.add(id);
  state.lastSel = id;
  $$('.row').forEach(r => r.classList.toggle('sel', state.selected.has(r.dataset.id)));
  updateSelBar();
}
function updateSelBar() {
  for (const id of [...state.selected]) if (!state.items.has(id)) state.selected.delete(id);
  const n = state.selected.size;
  $('#selCount').textContent = n;
  $('#selCountLabel').textContent = n === 1 ? 'seleccionada' : 'seleccionadas';
  const off = !n;
  $('#selFav').disabled = off; $('#selAddList').disabled = off; $('#selDelete').disabled = off;
  $('#selQueue').disabled = off;
  $('#selRemoveList').hidden = state.view.type !== 'list';
  const allFav = n > 0 && selIds().every(id => state.items.get(id).fav);
  $('#selFav').querySelector('.lbl').textContent = allFav ? 'Quitar favorito' : 'Favorito';
  $('#selAll').textContent = n === visibleItems().length && n > 0 ? 'Ninguna' : 'Todo';
}
async function bulkFav() {
  const ids = selIds(); if (!ids.length) return;
  const fav = !ids.every(id => state.items.get(id).fav);
  await Promise.all(ids.map(id => { const it = state.items.get(id); it.fav = fav; return DB.put('items', it); }));
  renderNav(); renderRows(); updateSelBar();
  toast(`${ids.length} ${fav ? 'marcada' : 'desmarcada'}${ids.length === 1 ? '' : 's'} como favorita${ids.length === 1 ? '' : 's'}`);
}
function openBulkListMenu(btn) {
  const menu = $('#menu');
  if (!state.lists.length) { newList(selIds()); return; }
  menu.innerHTML = `<div class="mh">Añadir ${state.selected.size} a una lista</div>` +
    state.lists.map(l => `<button type="button" role="menuitem" data-m="add" data-list="${l.id}">${esc(l.name)}</button>`).join('') +
    `<hr><button type="button" role="menuitem" data-m="newlist">Nueva lista…</button>`;
  menu.dataset.id = '';
  menu.dataset.bulk = '1';
  placeMenu(btn);
}
function bulkAddQueue() {
  const ids = selIds(); if (!ids.length) return;
  let added = 0;
  for (const id of ids) if (!state.queue.includes(id)) { state.queue.push(id); added++; }
  if (!state.order.length) { state.order = [...state.queue]; state.pos = 0; }
  toast(added ? `${added} añadida${added === 1 ? '' : 's'} a la cola` : 'Ya están todas en la cola');
  refreshQueue();
}
const bulkDelete = () => deleteItems(selIds());

/* ============================== 8. UI ============================== */
const PLACEHOLDER_VARIANTS = 4;   // debe coincidir con las variantes .ph[data-v] del CSS
/* Carátulas: se piden a Backblaze solo cuando aparecen en pantalla, se reutilizan mientras la pestaña esté abierta
   (coverMem) y se guardan en la caché del navegador (Cache Storage, por coverKey) para no volver a descargarlas
   al recargar ni en otra visita. El audio nunca se guarda: se reproduce por streaming.
   Mientras llegan se ve la letra de colores. */
const COVER_CACHE = 'orpheus-covers-v1';
const coverMem = new Map();             // coverKey -> blob: URL (memoria de la pestaña)
const coverWait = new Set(), coverBusy = new Set();
const coverFailAt = new Map();          // coverKey -> último fallo (evita reintentos seguidos sin conexión)
let coverBatch = null, coverStoreP = null;
function coverStore() {
  if (typeof caches === 'undefined') return null;
  if (!coverStoreP) coverStoreP = caches.open(COVER_CACHE).catch(() => null);
  return coverStoreP;
}
const coverCacheKey = k => location.origin + '/__cover/' + encodeURIComponent(k);
function coverSrc(it) {
  if (!it) return null;
  if (it.cover) return it.cover;                        // imagen recién añadida (aún en memoria)
  return it.coverKey ? (coverMem.get(it.coverKey) || null) : null;
}
function wantCover(id) {
  const it = state.items.get(id);
  if (!it || !it.coverKey || it.cover || coverMem.has(it.coverKey) || coverBusy.has(id)) return;
  const failedAt = coverFailAt.get(it.coverKey);
  if (failedAt && Date.now() - failedAt < 30000) return;
  coverWait.add(id);
  coverBatch ||= setTimeout(fetchCovers, 40);
}
async function fetchCovers() {
  coverBatch = null;
  const ids = [...coverWait]; coverWait.clear();
  if (!ids.length) return;
  ids.forEach(id => coverBusy.add(id));
  const keyOf = id => state.items.get(id)?.coverKey;
  try {
    const store = await coverStore();
    const keys = [...new Set(ids.map(keyOf).filter(Boolean))];
    /* 1) ¿Ya están en la caché del navegador? Se muestran al instante: ni firma ni descarga. */
    const cached = new Map();
    if (store) await Promise.all(keys.map(async k => {
      try {
        const r = await store.match(coverCacheKey(k));
        if (r) cached.set(k, await r.blob());
      } catch (e) { /* caché no disponible: se descarga */ }
    }));
    const need = new Map();                         // coverKey -> ids que esperan esa portada
    for (const id of ids) {
      const k = keyOf(id);
      if (!k) { coverBusy.delete(id); continue; }
      if (coverMem.has(k)) { paintCover(id); coverBusy.delete(id); continue; }
      const blob = cached.get(k);
      if (blob) {
        coverMem.set(k, URL.createObjectURL(blob));
        paintCover(id);
        coverBusy.delete(id);
      } else {
        if (!need.has(k)) need.set(k, []);
        need.get(k).push(id);
      }
    }
    const todo = [...need.keys()];
    if (!todo.length) return;
    /* 2) Las que faltan: un solo /sign-many para todas, descarga en paralelo y se guardan en la caché. */
    let urls = {};
    try { urls = await DB.streamUrls(todo); } catch (e) { /* sin conexión: se reintenta más tarde */ }
    await Promise.all(todo.map(async k => {
      const list = need.get(k);
      try {
        const u = urls[k];
        if (!u) { list.forEach(id => coverFailAt.set(k, Date.now())); return; }
        const r = await fetch(u, { cache: 'no-store' });
        if (!r.ok) { list.forEach(id => coverFailAt.set(k, Date.now())); return; }
        const blob = await r.blob();
        if (store) {
          try {
            await store.put(coverCacheKey(k), new Response(blob, { headers: { 'Content-Type': blob.type || 'image/jpeg' } }));
          } catch (e) { /* sin espacio o caché no disponible: se sigue usando la copia en memoria */ }
        }
        if (!coverMem.has(k)) coverMem.set(k, URL.createObjectURL(blob));
        list.forEach(id => paintCover(id));
        coverFailAt.delete(k);
      } catch (e) {
        list.forEach(id => coverFailAt.set(k, Date.now()));   // se reintenta la próxima vez que aparezca
      } finally {
        list.forEach(id => coverBusy.delete(id));
      }
    }));
  } finally {
    ids.forEach(id => coverBusy.delete(id));
  }
}

/* Precarga suave de carátulas en segundo plano: guarda en caché las que faltan (una sola vez),
   en tandas pequeñas y solo cuando hay conexión, para no gastar datos de golpe ni repetir descargas. */
let coverWarmRun = false;
async function warmCovers() {
  if (coverWarmRun || !navigator.onLine) return;
  const store = await coverStore();
  if (!store) return;
  const keys = [...new Set([...state.items.values()].map(it => it.coverKey).filter(k => k && !coverMem.has(k)))];
  if (!keys.length) return;
  coverWarmRun = true;
  try {
    const missing = [];
    for (const k of keys) {
      try { if (!(await store.match(coverCacheKey(k)))) missing.push(k); } catch (e) { return; }
    }
    for (let i = 0; i < missing.length; i += 20) {
      if (!navigator.onLine) break;
      const batch = missing.slice(i, i + 20);
      let urls = {};
      try { urls = await DB.streamUrls(batch); } catch (e) { break; }
      await Promise.all(batch.map(async k => {
        try {
          const u = urls[k]; if (!u) return;
          const r = await fetch(u, { cache: 'no-store' });
          if (!r.ok) return;
          const blob = await r.blob();
          try { await store.put(coverCacheKey(k), new Response(blob, { headers: { 'Content-Type': blob.type || 'image/jpeg' } })); } catch (e) {}
        } catch (e) { /* se omitió: volverá a intentarse en otra sesión */ }
      }));
      if (i + 20 < missing.length) await new Promise(res => setTimeout(res, 800));
    }
  } finally { coverWarmRun = false; }
}
function scheduleCoverWarm() {
  const run = () => { warmCovers().catch(() => {}); };
  if ('requestIdleCallback' in window) requestIdleCallback(run, { timeout: 4000 });
  else setTimeout(run, 1500);
}
function paintCover(id) {
  const it = state.items.get(id), src = coverSrc(it);
  if (!src) return;
  $$(`[data-cv="${CSS.escape(id)}"]`).forEach(el => { const img = new Image(); img.alt = ''; img.decoding = 'async'; img.src = src; el.replaceWith(img); });
  if (state.currentId === id) setMediaSession(it);
}
const coverIO = 'IntersectionObserver' in window
  ? new IntersectionObserver(es => { for (const e of es) if (e.isIntersecting) { coverIO.unobserve(e.target); wantCover(e.target.dataset.cv); } }, { rootMargin: '120px' })
  : null;
function watchCovers() {
  const nodes = $$('[data-cv]:not([data-cvo])');
  if (!nodes.length) return;
  nodes.forEach(el => { el.dataset.cvo = '1'; coverIO ? coverIO.observe(el) : wantCover(el.dataset.cv); });
}
let watchFrame = 0;
new MutationObserver(recs => {
  if (watchFrame) return;
  if (!recs.some(r => r.addedNodes && r.addedNodes.length)) return;
  watchFrame = requestAnimationFrame(() => { watchFrame = 0; watchCovers(); });
}).observe(document.documentElement, { childList: true, subtree: true });
function coverHTML(it) {
  const src = coverSrc(it);
  return src
    ? `<img src="${src}" alt="" loading="lazy" decoding="async">`
    : `<div class="ph" data-v="${hash(it.id) % PLACEHOLDER_VARIANTS}"${it.coverKey ? ` data-cv="${esc(it.id)}"` : ''}>${esc((it.title || '?').trim().charAt(0).toUpperCase())}</div>`;
}
const icon = (name, extra = '') => `<svg class="i" ${extra}><use href="#i-${name}"/></svg>`;

let toastTimer;
function toast(msg, ms = 2800) {
  const t = $('#toast');
  t.textContent = msg; t.hidden = false;
  clearTimeout(toastTimer);
  if (ms) toastTimer = setTimeout(() => { t.hidden = true; }, ms);
}

/* Diálogo reutilizable: texto (input) o confirmación */
function ask({ title, text = '', input = null, placeholder = '', ok = 'Aceptar' }) {
  return new Promise(res => {
    const dlg = $('#dlg'), inp = $('#dlgInput');
    $('#dlgTitle').textContent = title;
    $('#dlgText').textContent = text; $('#dlgText').hidden = !text;
    inp.hidden = input === null; inp.value = input ?? ''; inp.placeholder = placeholder;
    $('#dlgOk').textContent = ok;
    const close = v => { dlg.close(); res(v); };
    $('#dlgOk').onclick = () => close(input !== null ? (inp.value.trim() || null) : true);
    $('#dlgCancel').onclick = () => close(null);
    dlg.oncancel = () => res(null);
    inp.onkeydown = e => { if (e.key === 'Enter') { e.preventDefault(); $('#dlgOk').click(); } };
    dlg.showModal();
    if (input !== null) { inp.focus(); inp.select(); }
  });
}

/* Menú contextual de cada elemento */
function openMenu(btn, id) {
  const menu = $('#menu');
  const inList = state.view.type === 'list';
  const itm = state.items.get(id);
  menu.innerHTML =
    `<button type="button" role="menuitem" data-m="edit">Editar información…</button>` +
    (itm?.album ? `<button type="button" role="menuitem" data-m="goalbum">Ir al álbum</button>` : '') + `<hr>` +
    (state.lists.length ? `<div class="mh">Añadir a una lista</div>` + state.lists.map(l => `<button type="button" role="menuitem" data-m="add" data-list="${l.id}">${esc(l.name)}</button>`).join('') : '') +
    `<button type="button" role="menuitem" data-m="newlist">Nueva lista…</button><hr>` +
    (inList ? `<button type="button" role="menuitem" data-m="remove">Quitar de esta lista</button>` : '') +
    `<button type="button" role="menuitem" class="danger" data-m="delete">Eliminar de la biblioteca</button>`;
  menu.dataset.id = id;
  menu.dataset.bulk = '';
  placeMenu(btn);
}
function placeMenu(btn) {
  const menu = $('#menu');
  menu.hidden = false;
  const r = btn.getBoundingClientRect(), w = menu.offsetWidth, h = menu.offsetHeight;
  let x = Math.max(8, Math.min(r.right - w, innerWidth - w - 8));
  let y = r.bottom + 4; if (y + h > innerHeight - 8) y = Math.max(8, r.top - h - 4);
  menu.style.left = x + 'px'; menu.style.top = y + 'px';
}
const closeMenu = () => { $('#menu').hidden = true; $('#menu').dataset.bulk = ''; };

function setView(type, id = null) {
  state.view = { type, id };
  state.query = ''; $('#search').value = ''; $('#topbar').classList.remove('searching');
  state.sort = type === 'list' ? 'manual' : type === 'album' ? 'track' : 'added';
  state.selected.clear(); state.lastSel = null;
  if (state.selecting) { state.selecting = false; $('#app').classList.remove('selecting'); $('#selBar').hidden = true; const b = $('#selectModeBtn'); b.setAttribute('aria-pressed', 'false'); b.querySelector('.lbl').textContent = 'Seleccionar'; }
  renderNav(); renderMain();
  $('#rows').scrollTop = 0;
}
/* Opciones de orden según la vista; se muestran en el menú del botón de ordenar */
function sortOptions() {
  const opts = [['added', 'Recientes'], ['title', 'Título'], ['artist', 'Autor']];
  if (state.view.type === 'list') opts.unshift(['manual', 'Orden de la lista']);
  if (state.view.type === 'album') opts.unshift(['track', 'Nº de pista']);
  return opts;
}
function openSortMenu(btn) {
  const menu = $('#menu');
  menu.innerHTML = `<div class="mh">Ordenar por</div>` + sortOptions().map(([v, l]) =>
    `<button type="button" role="menuitemradio" aria-checked="${v === state.sort}" data-sort="${v}">${l}</button>`).join('');
  menu.dataset.id = '';
  menu.dataset.bulk = '';
  placeMenu(btn);
}

/* ---- Panel de listas (botón de la barra superior) ---- */
function setListsOpen(on) {
  if (on) document.documentElement.style.setProperty('--top-h', $('#topbar').offsetHeight + 'px');   // el panel nace justo bajo la barra real
  $('#app').classList.toggle('lists-open', on);
  const b = $('#listsBtn');
  b.setAttribute('aria-pressed', String(on));
  b.setAttribute('aria-expanded', String(on));
  b.setAttribute('aria-label', on ? 'Cerrar listas' : 'Ver listas');
}
document.addEventListener('pointerdown', e => {
  if ($('#app').classList.contains('lists-open') && !e.target.closest('.side, #listsBtn, dialog, .menu')) setListsOpen(false);
});

/* ---- Búsqueda (en móvil la lupa abre el campo sobre la barra superior) ---- */
function setSearching(on) {
  $('#topbar').classList.toggle('searching', on);
  if (on) { $('#search').focus(); return; }
  if (state.query) { state.query = ''; $('#search').value = ''; renderRows(); }
}

function renderNav() {
  const v = state.view;
  const cur = (t, id) => (v.type === t && (v.id || null) === (id || null)) ? ' aria-current="page"' : '';
  let h = `<button class="nav-item" type="button" data-view="library"${cur('library')}>${icon('grid')}<span>Biblioteca</span><em>${state.items.size}</em></button>`;
  h += `<button class="nav-item" type="button" data-view="favorites"${cur('favorites')}>${icon('heart')}<span>Favoritos</span><em>${[...state.items.values()].filter(i => i.fav).length}</em></button>`;
  h += `<button class="nav-item" type="button" data-view="albums"${(v.type === 'albums' || v.type === 'album') ? ' aria-current="page"' : ''}>${icon('disc')}<span>Álbumes</span><em>${getAlbums().length}</em></button>`;
  h += `<div class="nav-label">Listas</div>`;
  h += state.lists.map(l => `<button class="nav-item" type="button" data-view="list" data-id="${l.id}"${cur('list', l.id)}>${icon('list')}<span>${esc(l.name)}</span><em>${l.ids.filter(i => state.items.has(i)).length}</em></button>`).join('');
  h += `<button class="nav-item new" type="button" data-act="newlist">${icon('plus')}<span>Nueva lista</span></button>`;
  h += `<button class="nav-item new" type="button" data-act="logout">${icon('logout')}<span>Cerrar sesión</span></button>`;
  $('#nav').innerHTML = h;
  renderQuota();
}

/* ---- Espacio usado (círculo de la barra superior) ----
   Suma el tamaño de los archivos subidos desde Orpheus y lo compara con el cupo gratuito de Backblaze (CONFIG.storageLimitGB).
   Cian normal; naranja cuando se supera el 90 %. */
function storageUsed() { let n = 0; for (const it of state.items.values()) n += it.size || 0; return n; }
function setRing(fg, r, pct) {
  const c = 2 * Math.PI * r;
  fg.style.strokeDasharray = `${(c * pct) / 100} ${c}`;
  fg.style.opacity = pct > 0 ? 1 : 0;
  fg.closest('svg').classList.toggle('warn', pct >= 90);
}
function renderQuota() {
  const lim = CONFIG.storageLimitGB, limit = lim * 1e9, used = storageUsed();
  const pct = limit ? Math.min(100, (used / limit) * 100) : 0;
  const gb = b => (b / 1e9).toFixed(3);
  const n = state.items.size;
  setRing($('#ringSmFg'), 17, pct); setRing($('#ringLgFg'), 60, pct);
  $('#quotaPct').textContent = used && pct < 1 ? '<1%' : Math.round(pct) + '%';
  $('#quotaUsed').textContent = `${(used / 1e9).toFixed(2)} GB`;
  $('#quotaOf').textContent = `de ${lim} GB`;
  $('#quotaBtn').setAttribute('aria-label', `Espacio usado: ${pct.toFixed(1)}% (${gb(used)} GB de ${lim} GB)`);
  $('#quotaLgPct').textContent = pct.toFixed(1) + '%';
  $('#quotaLgAmt').textContent = `${gb(used)} GB / ${lim} GB`;
  $('#quotaLgFree').textContent = `Libre: ${gb(Math.max(0, limit - used))} GB, ${n} ${n === 1 ? 'archivo' : 'archivos'}`;
}

function renderMain() {
  const v = state.view;
  if (v.type === 'album' && !getAlbum(v.id)) return setView('albums');
  let title = 'Biblioteca';
  if (v.type === 'favorites') title = 'Favoritos';
  if (v.type === 'albums') title = 'Álbumes';
  if (v.type === 'album') title = getAlbum(v.id).name;
  if (v.type === 'list') title = getList(v.id)?.name || 'Lista';
  $('#viewTitle').textContent = title;
  $('#viewActions').innerHTML = v.type === 'list'
    ? `<button class="btn ghost sm" type="button" data-act="rename-list" aria-label="Renombrar lista">${icon('edit')}<span class="lbl">Renombrar</span></button><button class="btn ghost sm danger" type="button" data-act="delete-list" aria-label="Eliminar lista">${icon('trash')}<span class="lbl">Eliminar lista</span></button>`
    : v.type === 'album' ? `<button class="btn ghost sm" type="button" data-act="to-albums" aria-label="Todos los álbumes">${icon('back')}<span class="lbl">Todos los álbumes</span></button>` : '';
  if (v.type === 'albums' && state.selecting) setSelectMode(false);
  $('#playAll').hidden = $('#sortBtn').hidden = $('#selectModeBtn').hidden = v.type === 'albums';
  renderRows();
}

function emptyHTML() {
  const v = state.view;
  if (state.query.trim()) return `<div class="empty"><div class="big">Sin resultados</div><p>No hay nada que coincida con «${esc(state.query)}».</p></div>`;
  if (v.type === 'favorites') return `<div class="empty"><div class="big">Aún no hay favoritos</div><p>Marca el corazón de cualquier elemento y aparecerá aquí.</p></div>`;
  if (v.type === 'albums') return `<div class="empty"><div class="big">Aún no hay álbumes</div><p>Se crean solos cuando varios elementos comparten el campo Álbum. Puedes editarlo desde el menú ⋯.</p></div>`;
  if (v.type === 'list') return `<div class="empty"><div class="big">Esta lista está vacía</div><p>Abre el menú ⋯ de un elemento de la biblioteca y elige esta lista.</p></div>`;
  return `<div class="empty"><img class="empty-logo" src="${CONFIG.logoSrc}" alt=""><div class="big">Todo listo para empezar</div><p>Arrastra tus archivos a esta ventana o pulsa el botón para añadirlos.</p><button class="btn primary" type="button" data-act="add">${icon('plus')}Añadir archivos</button></div>`;
}

function rowHTML(it) {
  return `<div class="row${state.selected.has(it.id) ? ' sel' : ''}" role="listitem" tabindex="0" aria-selected="${state.selected.has(it.id)}" data-id="${it.id}">
    <span class="sel-box" data-act="sel" aria-label="Marcar canción">${icon('check')}</span>
    <div class="thumb">${coverHTML(it)}<span class="pl">${icon('play')}</span></div>
    <div class="meta"><div class="t">${esc(it.title)}</div><div class="a">${esc(it.artist || 'Sin autor')}</div></div>
    <div class="alb">${esc(it.album)}</div>
    <div class="dur">${it.duration ? fmt(it.duration) : ''}</div>
    <button class="icon-btn fav" type="button" data-act="fav" aria-label="Favorito" aria-pressed="${it.fav}">${icon('heart')}</button>
    <button class="icon-btn" type="button" data-act="more" aria-label="Más opciones" aria-haspopup="menu">${icon('more', 'style="fill:currentColor"')}</button>
  </div>`;
}

const albumHTML = a => `<button class="album" type="button" data-album="${esc(a.key)}">
    <div class="alb-cover">${coverSrc(a.coverItem) ? `<img src="${coverSrc(a.coverItem)}" alt="" loading="lazy" decoding="async">` : `<div class="ph" data-v="${hash(a.key) % PLACEHOLDER_VARIANTS}"${a.coverItem && a.coverItem.coverKey ? ` data-cv="${esc(a.coverItem.id)}"` : ''}>${esc(a.name.charAt(0).toUpperCase())}</div>`}</div>
    <div class="alb-name">${esc(a.name)}</div>
    <div class="alb-sub">${esc(a.artist || 'Sin autor')} · ${a.ids.length}</div>
  </button>`;

function renderRows() {
  const v = state.view;
  $('#playShuffle').disabled = !state.items.size;
  if (v.type === 'albums') {
    const q = state.query.trim().toLowerCase();
    const albums = getAlbums().filter(a => !q || `${a.name} ${a.artist}`.toLowerCase().includes(q));
    $('#viewSub').textContent = albums.length ? `${albums.length} ${albums.length === 1 ? 'álbum' : 'álbumes'}` : '';
    $('#rows').innerHTML = albums.length ? `<div class="album-grid">${albums.map(albumHTML).join('')}</div>` : emptyHTML();
    return;
  }
  const arr = visibleItems();
  const total = arr.reduce((s, i) => s + (i.duration || 0), 0);
  let sub = arr.length ? `${arr.length} ${arr.length === 1 ? 'elemento' : 'elementos'}${total ? ', ' + fmtTotal(total) : ''}` : '';
  if (v.type === 'album' && sub) { const a = getAlbum(v.id); if (a?.artist) sub = `${a.artist} · ${sub}`; }
  $('#viewSub').textContent = sub;
  $('#playAll').disabled = !arr.length;
  $('#rows').innerHTML = arr.length ? arr.map(rowHTML).join('') : emptyHTML();
  markPlaying();
  updateSelBar();
}

function markPlaying() {
  const playing = !audio.paused && !audio.ended && !!state.currentId;
  $$('.row').forEach(r => {
    const cur = r.dataset.id === state.currentId;
    r.classList.toggle('current', cur);
    r.querySelector('.pl use').setAttribute('href', cur && playing ? '#i-pause' : '#i-play');
  });
}

function updateNowPlaying() {
  const it = state.items.get(state.currentId);
  $('#player').classList.toggle('idle', !it);
  $('#npTitle').textContent = it ? it.title : 'Nada seleccionado';
  $('#npArtist').textContent = it ? (it.artist || 'Sin autor') : 'Elige algo de la biblioteca';
  $('#npCover').innerHTML = it ? coverHTML(it) : icon('feather', 'style="width:26px;height:26px"');
  $('#miniCover').innerHTML = it ? coverHTML(it) : '';
  $('#miniTitle').textContent = it ? it.title : '';
  $('#miniArtist').textContent = it ? (it.artist || 'Sin autor') : '';
  updatePlayIcon();
  if (!it && state.expanded) setExpanded(false);
}
function updatePlayIcon() {
  const playing = !audio.paused && !audio.ended;
  $('#player').classList.toggle('playing', playing);  // gira el CD del reproductor a pantalla completa
  $('#playBtn use').setAttribute('href', playing ? '#i-pause' : '#i-play');
  $('#playBtn').setAttribute('aria-label', playing ? 'Pausar' : 'Reproducir');
  $('#miniPlay use').setAttribute('href', playing ? '#i-pause' : '#i-play');
  $('#miniPlay').setAttribute('aria-label', playing ? 'Pausar' : 'Reproducir');
}
function updateModes() {
  const s = $('#shuffleBtn'), r = $('#repeatBtn');
  s.setAttribute('aria-pressed', state.shuffle);
  r.setAttribute('aria-pressed', state.repeat !== 'off');
  r.setAttribute('aria-label', 'Repetir: ' + ({ off: 'desactivado', all: 'todo', one: 'uno' })[state.repeat]);
  r.querySelector('.badge').hidden = state.repeat !== 'one';
}
function setRange(el, val, max) { el.value = val; el.style.setProperty('--p', (max ? Math.min(100, (val / max) * 100) : 0) + '%'); }
function updateTimes() {
  const d = isFinite(audio.duration) ? audio.duration : (state.items.get(state.currentId)?.duration || 0);
  $('#tCur').textContent = fmt(audio.currentTime || 0);
  $('#tDur').textContent = fmt(d);
  if (!scrubbing) setRange($('#seek'), d ? (audio.currentTime / d) * 1000 : 0, 1000);
  $('#miniProg').style.width = (d ? Math.min(100, (audio.currentTime / d) * 100) : 0) + '%';
}
function updateVolume() {
  const v = audio.muted ? 0 : audio.volume;
  setRange($('#volume'), v, 1);
  $('#muteBtn use').setAttribute('href', v === 0 ? '#i-mute' : '#i-vol');
}
/* ---- Cola de reproducción: ventana desplegable ---- */
function sourceLabel() {
  const s = state.source;
  if (s.type === 'favorites') return 'Favoritos';
  if (s.type === 'album') return getAlbum(s.id)?.name || 'Álbum';
  if (s.type === 'list') return getList(s.id)?.name || 'Lista';
  return 'Biblioteca';
}
function queueRowHTML(id) {
  const it = state.items.get(id); if (!it) return '';
  return `<div class="q-row" role="listitem" data-id="${id}">
    <span class="q-handle" aria-label="Arrastrar para cambiar el orden">${icon('grip', 'style="fill:currentColor"')}</span>
    <div class="thumb">${coverHTML(it)}</div>
    <div class="meta"><div class="t">${esc(it.title)}</div><div class="a">${esc(it.artist || 'Sin autor')}${state.temp.has(id) ? ' · temporal' : ''}</div></div>
    <div class="dur">${it.duration ? fmt(it.duration) : ''}</div>
    <button class="icon-btn" type="button" data-q="rm" aria-label="Quitar de la cola">${icon('x')}</button>
  </div>`;
}
function renderQueue() {
  $('#qList').innerHTML = state.order.map(queueRowHTML).join('');
  $('#qInfo').textContent = `${sourceLabel()} · ${state.order.length}${state.shuffle ? ' · aleatorio' : ''}`;
  markQueue();
}
const refreshQueue = () => { if (state.expanded) renderQueue(); };
function markQueue() {
  if (!state.expanded) return;
  const rows = $('#qList').children;
  for (let i = 0; i < rows.length; i++) rows[i].classList.toggle('current', i === state.pos);
}
function setExpanded(on) {
  if (on && !state.currentId) return;
  state.expanded = on;
  $('#player').classList.toggle('expanded', on);
  $('#queue').hidden = !on;
  const b = $('#expandBtn');
  b.setAttribute('aria-expanded', String(on));
  b.setAttribute('aria-label', on ? 'Cerrar cola de reproducción' : 'Abrir cola de reproducción');
  $('#player').classList.remove('scrolled');
  if (on) { renderQueue(); $('#pScroll').scrollTop = 0; }
}
function removeFromQueue(i) {
  const id = state.order[i]; if (id == null) return;
  const wasCurrent = i === state.pos;
  state.order.splice(i, 1);
  state.queue = state.queue.filter(x => x !== id);
  state.temp.delete(id);
  if (i < state.pos) state.pos--;
  if (wasCurrent) {
    if (!state.order.length) { state.pos = -1; stopPlayback(); return; }
    state.pos = Math.min(i, state.order.length - 1);
    playId(state.order[state.pos]);
  }
  renderQueue();
}
/* Arrastrar para reordenar (puntero: sirve con ratón y con dedo) */
function bindQueue() {
  const list = $('#qList');
  let drag = null;
  list.addEventListener('pointerdown', e => {
    const h = e.target.closest('.q-handle'); if (!h) return;
    e.preventDefault();
    list.setPointerCapture(e.pointerId);
    drag = { row: h.closest('.q-row'), pid: e.pointerId };
    drag.row.classList.add('dragging');
  });
  list.addEventListener('pointermove', e => {
    if (!drag || e.pointerId !== drag.pid) return;
    const sc = $('#pScroll'), r = sc.getBoundingClientRect();
    if (e.clientY < r.top + 36) sc.scrollTop -= 14; else if (e.clientY > r.bottom - 36) sc.scrollTop += 14;
    let before = null;
    for (const s of list.children) {
      if (s === drag.row) continue;
      const b = s.getBoundingClientRect();
      if (e.clientY < b.top + b.height / 2) { before = s; break; }
    }
    if (before !== drag.row.nextElementSibling) list.insertBefore(drag.row, before);
  });
  const end = e => {
    if (!drag || e.pointerId !== drag.pid) return;
    drag.row.classList.remove('dragging'); drag = null;
    const ids = [...list.children].map(r => r.dataset.id);
    if (ids.join() === state.order.join()) return;
    state.order = ids;
    if (!state.shuffle) state.queue = [...ids];          // sin aleatorio, el nuevo orden pasa a ser el orden base
    state.pos = Math.max(0, ids.indexOf(state.currentId));
    markQueue();
  };
  list.addEventListener('pointerup', end);
  list.addEventListener('pointercancel', end);
  list.addEventListener('click', e => {
    const row = e.target.closest('.q-row'); if (!row || e.target.closest('.q-handle')) return;
    const i = [...list.children].indexOf(row);
    if (e.target.closest('[data-q="rm"]')) return removeFromQueue(i);
    if (i === state.pos) return togglePlay();
    jumpTo(i);
  });
}

/* Deslizar hacia abajo para cerrar la ventana (solo si el panel está arriba del todo) */
function bindSheet() {
  const p = $('#player'), sc = $('#pScroll');
  let y0 = null, dy = 0;
  /* Al deslizar la cola hacia abajo, aparece la canción actual compacta arriba (los botones ya quedan fijos abajo) */
  sc.addEventListener('scroll', () => {
    if (!state.expanded) return;
    p.classList.toggle('scrolled', sc.scrollTop > Math.max(80, $('.now').offsetHeight - 80));
  }, { passive: true });
  $('#miniMain').onclick = () => sc.scrollTo({ top: 0, behavior: 'smooth' });
  $('#miniPlay').onclick = togglePlay;
  p.addEventListener('touchstart', e => {
    if (!state.expanded || sc.scrollTop > 0 || e.target.closest('.q-handle,input[type=range],.ctrl,.vol,.mini')) { y0 = null; return; }
    y0 = e.touches[0].clientY; dy = 0;
  }, { passive: true });
  p.addEventListener('touchmove', e => {
    if (y0 == null) return;
    dy = e.touches[0].clientY - y0;
    if (dy > 0 && sc.scrollTop <= 0) {
      if (e.cancelable) e.preventDefault();
      p.style.transition = 'none'; p.style.transform = `translateY(${dy}px)`;
    } else { p.style.transform = ''; }
  }, { passive: false });
  const end = () => {
    if (y0 == null) return;
    const close = dy > 110;
    y0 = null; dy = 0;
    p.style.transition = 'transform .18s';
    p.style.transform = close ? 'translateY(100%)' : '';
    setTimeout(() => { p.style.transition = ''; if (close) { setExpanded(false); p.style.transform = ''; } }, 190);
  };
  p.addEventListener('touchend', end);
  p.addEventListener('touchcancel', end);
}

/* ---- Editar información (título, autor, álbum, nº de pista) ---- */
let editingId = null;
function editItem(id) {
  const it = state.items.get(id); if (!it) return;
  editingId = id;
  const all = [...state.items.values()];
  const uniq = arr => [...new Set(arr.map(x => (x || '').trim()).filter(Boolean))].sort(collator.compare);
  $('#dlArtists').innerHTML = uniq(all.map(i => i.artist)).map(a => `<option value="${esc(a)}">`).join('');
  $('#dlAlbums').innerHTML = uniq(all.map(i => i.album)).map(a => `<option value="${esc(a)}">`).join('');
  $('#edTitle').value = it.title || '';
  $('#edArtist').value = it.artist || '';
  $('#edAlbum').value = it.album || '';
  $('#edTrack').value = it.track || '';
  $('#editDlg').showModal();
  $('#edTitle').focus(); $('#edTitle').select();
}
async function saveEdit(e) {
  e.preventDefault();
  const it = state.items.get(editingId);
  if (!it) return $('#editDlg').close();
  const title = $('#edTitle').value.trim();
  if (!title) return $('#edTitle').focus();
  it.title = title;
  it.artist = $('#edArtist').value.trim();
  it.album = $('#edAlbum').value.trim();
  it.track = Math.max(0, parseInt($('#edTrack').value, 10) || 0);
  $('#editDlg').close();
  await DB.put('items', it);
  if (state.currentId === it.id) { updateNowPlaying(); setMediaSession(it); }
  renderNav(); renderMain(); refreshQueue();
  toast('Información guardada');
}

/* ---- Cabecera plegable ---- */
function setHeadCollapsed(on, save = true) {
  $('#head').classList.toggle('collapsed', on);
  $('#app').classList.toggle('top-hidden', on);
  const b = $('#headToggle');
  b.setAttribute('aria-expanded', String(!on));
  b.setAttribute('aria-label', on ? 'Mostrar barra superior' : 'Ocultar barra superior');
  if (save) savePrefs();
}

/* ============================ 9. EVENTS ============================ */
function bindEvents() {
  /* Navegación */
  $('#nav').addEventListener('click', e => {
    const b = e.target.closest('button'); if (!b) return;
    setListsOpen(false);
    if (b.dataset.act === 'newlist') return newList().then(l => l && setView('list', l.id));
    if (b.dataset.act === 'logout') return logout();
    if (b.dataset.view) setView(b.dataset.view, b.dataset.id || null);
  });

  /* Cabecera */
  $('#addBtn').onclick = () => $('#fileInput').click();
  $('#fileInput').onchange = e => { importFiles(e.target.files); e.target.value = ''; };
  $('#playAll').onclick = () => { const a = visibleItems(); if (a.length) playFromView(a[0].id, true); };
  $('#playShuffle').onclick = playRandom;
  $('#headToggle').onclick = () => setHeadCollapsed(!$('#head').classList.contains('collapsed'));
  $('#editForm').onsubmit = saveEdit;
  $('#edCancel').onclick = () => $('#editDlg').close();
  $('#search').oninput = e => { state.query = e.target.value; renderRows(); };
  $('#sortBtn').onclick = e => openSortMenu(e.currentTarget);
  $('#selectModeBtn').onclick = () => setSelectMode(!state.selecting);
  $('#selClose').onclick = () => setSelectMode(false);
  $('#selAll').onclick = () => {
    const vis = visibleItems().map(i => i.id);
    if (state.selected.size === vis.length && vis.length) state.selected.clear();
    else vis.forEach(id => state.selected.add(id));
    renderRows(); updateSelBar();
  };
  $('#selNone').onclick = () => { state.selected.clear(); renderRows(); updateSelBar(); };
  $('#selFav').onclick = bulkFav;
  $('#selAddList').onclick = e => openBulkListMenu(e.currentTarget);
  $('#selRemoveList').onclick = () => removeFromList(selIds());
  $('#selDelete').onclick = bulkDelete;
  $('#selQueue').onclick = bulkAddQueue;
  $('#listsBtn').onclick = () => setListsOpen(!$('#app').classList.contains('lists-open'));
  $('#searchBtn').onclick = () => setSearching(true);
  $('#searchClose').onclick = () => setSearching(false);
  $('#search').addEventListener('keydown', e => { if (e.key === 'Escape') setSearching(false); });
  $('#quotaBtn').onclick = () => $('#quotaDlg').showModal();
  $('#quotaClose').onclick = () => $('#quotaDlg').close();
  $('.head').addEventListener('click', e => {
    const b = e.target.closest('[data-act]'); if (!b) return;
    if (b.dataset.act === 'rename-list') renameList();
    if (b.dataset.act === 'delete-list') deleteList();
    if (b.dataset.act === 'to-albums') setView('albums');
  });

  /* Filas */
  const rows = $('#rows');
  rows.addEventListener('click', e => {
    const act = e.target.closest('[data-act]');
    if (act && act.dataset.act === 'add') return $('#fileInput').click();
    const al = e.target.closest('.album'); if (al) return setView('album', al.dataset.album);
    const row = e.target.closest('.row'); if (!row) return;
    const id = row.dataset.id;
    if (act?.dataset.act === 'fav' && !state.selecting) return toggleFav(id);
    if (act?.dataset.act === 'more' && !state.selecting) return openMenu(act, id);
    /* En modo selección (o con Shift/Ctrl+clic) se marca la fila sin reproducirla */
    if (state.selecting || e.shiftKey || e.ctrlKey || e.metaKey || act?.dataset.act === 'sel') {
      if (!state.selecting) setSelectMode(true);
      toggleSel(id, e.shiftKey);
      return;
    }
    if (id === state.currentId) togglePlay(); else playFromView(id);
  });
  rows.addEventListener('keydown', e => {
    const row = e.target.closest('.row');
    if (row && e.target === row && (e.key === 'Enter' || e.key === ' ')) { e.preventDefault(); row.click(); }
  });
  rows.addEventListener('scroll', closeMenu, { passive: true });

  /* Menú contextual */
  $('#menu').addEventListener('click', async e => {
    const b = e.target.closest('button'); if (!b) return;
    if (b.dataset.sort) { state.sort = b.dataset.sort; closeMenu(); renderRows(); return; }
    const id = $('#menu').dataset.id, ids = $('#menu').dataset.bulk === '1' ? selIds() : [id]; closeMenu();
    if (b.dataset.m === 'add') addToList(b.dataset.list, ids);
    else if (b.dataset.m === 'newlist') newList(ids);
    else if (b.dataset.m === 'remove') removeFromList(ids);
    else if (b.dataset.m === 'delete') deleteItems(ids);
    else if (b.dataset.m === 'edit') editItem(id);
    else if (b.dataset.m === 'goalbum') { const it = state.items.get(id); if (it) setView('album', albumKey(it.album)); }
  });
  document.addEventListener('pointerdown', e => { if (!$('#menu').hidden && !e.target.closest('#menu')) closeMenu(); });
  addEventListener('resize', closeMenu);

  /* Reproductor */
  $('#playBtn').onclick = togglePlay;
  $('#prevBtn').onclick = prev;
  $('#nextBtn').onclick = () => step(1);
  $('#shuffleBtn').onclick = toggleShuffle;
  $('#repeatBtn').onclick = cycleRepeat;
  const seek = $('#seek');
  seek.addEventListener('pointerdown', () => { scrubbing = true; });
  addEventListener('pointerup', () => { scrubbing = false; });
  seek.addEventListener('input', () => {
    const d = audio.duration;
    if (isFinite(d)) audio.currentTime = (seek.value / 1000) * d;
    setRange(seek, +seek.value, 1000); $('#tCur').textContent = fmt(audio.currentTime);
  });
  $('#volume').addEventListener('input', e => { audio.muted = false; audio.volume = +e.target.value; updateVolume(); savePrefs(); });
  $('#muteBtn').onclick = () => { audio.muted = !audio.muted; updateVolume(); };
  $('#expandBtn').onclick = () => setExpanded(!state.expanded);
  $('.now').addEventListener('click', e => { if (!state.expanded && state.currentId && e.target.closest('.np-cover,.np-text')) setExpanded(true); });
  bindQueue(); bindSheet();

  audio.addEventListener('timeupdate', updateTimes);
  audio.addEventListener('durationchange', updateTimes);
  audio.addEventListener('loadedmetadata', () => {
    const it = state.items.get(state.currentId);
    if (it && !it.duration && isFinite(audio.duration)) { it.duration = audio.duration; DB.put('items', it).catch(() => {}); renderRows(); }
    updateTimes();
  });
  audio.addEventListener('play', () => { updatePlayIcon(); markPlaying(); });
  audio.addEventListener('pause', () => { updatePlayIcon(); markPlaying(); });
  audio.addEventListener('playing', () => { errorStreak = 0; });
  audio.addEventListener('ended', () => step(1, true));
  audio.addEventListener('error', async () => {
    if (!state.currentId || !audio.getAttribute('src')) return;
    if (!triedData) {                          // un reintento con una URL nueva (por si la anterior caducó)
      triedData = true;
      const id = state.currentId;
      try { const u = await DB.streamUrl(id, true); if (state.currentId === id) { await loadSource(u); return; } } catch (e) {}
    }
    const it = state.items.get(state.currentId);
    toast(`No se puede abrir «${it ? it.title : 'el archivo'}»`);
    if (++errorStreak <= 3 && state.order.length > 1) setTimeout(() => step(1, true), 600);
  });

  /* Controles del sistema (pantalla de bloqueo, teclas multimedia) */
  if ('mediaSession' in navigator) {
    const set = (a, f) => { try { navigator.mediaSession.setActionHandler(a, f); } catch (e) {} };
    set('play', () => audio.play().catch(() => {}));
    set('pause', () => audio.pause());
    set('previoustrack', prev);
    set('nexttrack', () => step(1));
    set('seekto', d => { if (d.seekTime != null) audio.currentTime = d.seekTime; });
  }

  /* Arrastrar y soltar */
  let depth = 0;
  const hasFiles = e => e.dataTransfer && [...e.dataTransfer.types].includes('Files');
  addEventListener('dragenter', e => { if (hasFiles(e)) { depth++; $('#drop').hidden = false; } });
  addEventListener('dragleave', e => { if (hasFiles(e) && --depth <= 0) { depth = 0; $('#drop').hidden = true; } });
  addEventListener('dragover', e => { if (hasFiles(e)) e.preventDefault(); });
  addEventListener('drop', e => {
    if (!hasFiles(e)) return;
    e.preventDefault(); depth = 0; $('#drop').hidden = true;
    importFiles(e.dataTransfer.files);
  });

  /* Atajos de teclado: Espacio, ← →, Shift+← →, ↑ ↓, M */
  addEventListener('keydown', e => {
    if (e.target.closest('input,select,textarea,dialog')) return;
    if (e.ctrlKey || e.metaKey || e.altKey) return;
    if (e.key === 'Escape') { if (!$('#menu').hidden) closeMenu(); else if (state.selecting) setSelectMode(false); else if (state.expanded) setExpanded(false); else setListsOpen(false); return; }
    if (e.key.toLowerCase() === 'a' && state.selecting) { e.preventDefault(); $('#selAll').click(); return; }
    if (e.key === ' ' && !e.target.closest('button,.row,.menu')) { e.preventDefault(); togglePlay(); }
    else if (e.key === 'ArrowRight') { e.preventDefault(); e.shiftKey ? step(1) : (audio.currentTime += CONFIG.seekStepSec); }
    else if (e.key === 'ArrowLeft') { e.preventDefault(); e.shiftKey ? prev() : (audio.currentTime -= CONFIG.seekStepSec); }
    else if (e.key === 'ArrowUp') { e.preventDefault(); audio.volume = Math.min(1, audio.volume + CONFIG.volumeStep); updateVolume(); savePrefs(); }
    else if (e.key === 'ArrowDown') { e.preventDefault(); audio.volume = Math.max(0, audio.volume - CONFIG.volumeStep); updateVolume(); savePrefs(); }
    else if (e.key.toLowerCase() === 'm') { audio.muted = !audio.muted; updateVolume(); }
  });
}

/* ===================== 10. SESIÓN, SINCRONIZACIÓN E INICIO ===================== */
async function loadFromDB() {
  const [items, lists] = await Promise.all([DB.all('items'), DB.all('lists')]);
  state.items = new Map(items.map(i => [i.id, i]));
  state.lists = lists.sort((a, b) => a.created - b.created);
  if (state.view.type === 'list' && !getList(state.view.id)) state.view = { type: 'library', id: null };
  scheduleCoverWarm();
}

/* Pantalla de entrada: se muestra una sola vez por dispositivo */
function showLogin() {
  return new Promise(res => {
    const dlg = $('#login'), form = $('#loginForm'), pw = $('#loginPass'), err = $('#loginErr'), btn = $('#loginOk');
    dlg.oncancel = e => e.preventDefault();          // no se puede cerrar sin entrar
    form.onsubmit = async e => {
      e.preventDefault();
      err.hidden = true; btn.disabled = true; btn.textContent = 'Entrando…';
      try {
        /* Comprobación local: evita enviar contraseñas incorrectas al Worker (y que cuenten para el bloqueo). */
        if (pw.value !== CONFIG.loginPassword) { const e = new Error('Contraseña incorrecta.'); e.status = 401; throw e; }
        await Cloud.signIn(pw.value);
        pw.value = ''; dlg.close(); res();
      } catch (ex) {
        const msg = String(ex.message || '');
        if (!ex.status) err.textContent = 'Sin conexión. Inténtalo de nuevo.';
        else if (ex.status === 401 && /falta iniciar sesi/i.test(msg))
          err.textContent = 'El Worker de Cloudflare está desactualizado. Vuelve a desplegar worker/worker.js.';
        else if (ex.status === 401) err.textContent = 'Contraseña incorrecta.';
        else err.textContent = msg;
        err.hidden = false; pw.select();
      } finally { btn.disabled = false; btn.textContent = 'Entrar'; }
    };
    if (!dlg.open) dlg.showModal();
    pw.focus();
  });
}

async function runSync(silent) {
  const r = await DB.sync();
  if (r === 'busy' || r === 'same') return;
  if (!Cloud.hasSession()) { await showLogin(); return runSync(silent); }
  if (r === 'ok') { await loadFromDB(); renderNav(); renderMain(); }
  else if (!silent) toast('Sin conexión: los cambios se subirán cuando vuelva', 4000);
}

async function logout() {
  const n = DB.pending();
  const ok = await ask({
    title: 'Cerrar sesión',
    text: 'Tendrás que volver a escribir la contraseña. Tu biblioteca sigue guardada en la nube.' +
      (n ? ` Ojo: hay ${n} cambio${n === 1 ? '' : 's'} sin guardar que se perderían.` : ''),
    ok: 'Cerrar sesión',
  });
  if (!ok) return;
  stopPlayback();
  Cloud.signOut();
  location.reload();
}

/* Restos de versiones anteriores (copias en el navegador): se borran para que no quede nada en el dispositivo */
function cleanupLegacy() {
  try { for (const k of ['orpheus-synced', 'orpheus-synced2', 'orpheus-pending', 'orpheus-pending2', 'orpheus-etag', 'orpheus-session', 'orpheus-head']) localStorage.removeItem(k); } catch (e) {}
  if (!CONFIG.rememberLogin) { try { localStorage.removeItem('orpheus-token'); } catch (e) {} }
  try { if (window.indexedDB) indexedDB.deleteDatabase('qurupeco-db'); } catch (e) {}
}

/* ============================ 11. INIT ============================= */
(async function init() {
  cleanupLegacy();

  /* 1. Contraseña (una vez por pestaña) */
  if (!Cloud.hasSession()) await showLogin();

  /* 2. Descargar la biblioteca */
  toast('Cargando tu biblioteca…', 0);
  for (;;) {
    try { await DB.load(); break; }
    catch (e) {
      if (e.status === 401 || e.status === 403) { $('#toast').hidden = true; await showLogin(); toast('Cargando tu biblioteca…', 0); continue; }
      toast('No se pudo conectar. Reintentando…', 0);
      await new Promise(r => setTimeout(r, 3000));
    }
  }
  $('#toast').hidden = true;

  await loadFromDB();
  const prefs = await DB.get('settings', 'prefs');
  audio.volume = prefs?.volume ?? CONFIG.defaultVolume;
  state.shuffle = !!prefs?.shuffle;
  state.repeat = prefs?.repeat || 'off';
  setHeadCollapsed(!!prefs?.head, false);
  bindEvents();
  renderNav(); renderMain();
  updateNowPlaying(); updateModes(); updateVolume(); updateTimes();

  /* 3. Mantenerse al día con otros dispositivos: al volver la conexión y al volver a la pestaña */
  addEventListener('online', () => runSync(true));
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden && Date.now() - DB.lastSync() > 300000) runSync(true);   // como mucho una comprobación cada 5 min
  });
  addEventListener('beforeunload', e => { if (DB.pending()) { e.preventDefault(); e.returnValue = ''; } });   // avisa si hay cambios sin subir
})();
