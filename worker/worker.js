/* Orpheus · Worker de Cloudflare (versión sin Supabase)
   Es el único "servidor" de Orpheus. Hace tres cosas:
   · Inicio de sesión: comprueba tu contraseña (con bloqueo automático si alguien intenta adivinarla) y entrega una sesión firmada.
   · Biblioteca: guarda la lista de canciones, listas y favoritos como un archivo JSON dentro de tu bucket de Backblaze.
   · Audio y carátulas: sube, borra y reproduce por streaming desde el bucket privado.
   Las claves viven solo aquí, como "Secrets" de Cloudflare (nadie puede leerlas). */

/* ===== Datos públicos (no son secretos) ===== */
const B2_ENDPOINT = 's3.us-east-005.backblazeb2.com';
const B2_BUCKET   = 'orpheus-music';
const URL_TTL     = 6 * 3600;                 // los enlaces de reproducción duran 6 horas
const SESSION_TTL = 60 * 24 * 3600;           // la sesión dura 60 días y se renueva sola cada vez que abres la página
const MAX_BYTES   = 60 * 1024 * 1024;         // tope por archivo
const MAX_LIB     = 8 * 1024 * 1024;          // tope del archivo de biblioteca
const MAX_FAILS   = 5;                        // intentos fallidos desde una misma conexión antes de bloquearla
const LOCK_S      = 30 * 60;                  // duración del bloqueo (30 minutos)
const GLOBAL_MAX  = 60;                       // intentos fallidos entre todas las conexiones en una hora antes de bloquear el inicio de sesión
const LIB_CACHE_S = 7 * 24 * 3600;            // la biblioteca se guarda en la caché del borde para no bajarla de Backblaze en cada visita
const COVER_CACHE_S = 365 * 24 * 3600;        // las carátulas (cov-<id>) nunca cambian: se guardan en la caché del borde
const ACCESS_PASSWORD = '088808';             // contraseña simple de acceso (ventana de login de la página)
/* Variables que añades en Cloudflare (Settings → Variables and Secrets):
   Secrets: B2_KEY_ID, B2_APP_KEY, SIGN_SECRET
   Text:    ALLOWED_USER_ID  (nombre de tu carpeta en el bucket; deja el mismo que ya tienes para conservar tus canciones) */

const te = new TextEncoder();
const hex = buf => [...new Uint8Array(buf)].map(b => b.toString(16).padStart(2, '0')).join('');
const sleep = ms => new Promise(r => setTimeout(r, ms));
const now = () => Math.floor(Date.now() / 1000);

/* Caché del borde de Cloudflare (Cache API). Guarda la biblioteca y las carátulas para no
   volver a pedirlas a Backblaze en cada visita. Si el dominio no la admite, se ignora sin fallar. */
function edgeCache() { try { return typeof caches !== 'undefined' && caches.default ? caches.default : null; } catch (e) { return null; } }
async function cacheGet(key) { const c = edgeCache(); if (!c) return null; try { return await c.match(key); } catch (e) { return null; } }
async function cachePut(key, res) { const c = edgeCache(); if (!c) return; try { await c.put(key, res); } catch (e) {} }
const libCacheKey = (origin, uid) => new Request(`${origin}/__cache/library/${encodeURIComponent(uid)}`, { method: 'GET' });
const coverCacheKey = (origin, uid, id) => new Request(`${origin}/__cache/cover/${encodeURIComponent(uid)}/${encodeURIComponent(id)}`, { method: 'GET' });

const keyCache = new Map();
async function hmacKey(secret) {
  if (!keyCache.has(secret)) keyCache.set(secret, crypto.subtle.importKey('raw', te.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']));
  return keyCache.get(secret);
}
async function hmacRaw(key, data) {
  const k = typeof key === 'string' ? await hmacKey(key) : await crypto.subtle.importKey('raw', key, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return new Uint8Array(await crypto.subtle.sign('HMAC', k, typeof data === 'string' ? te.encode(data) : data));
}
const hmacHex = (secret, data) => hmacRaw(secret, data).then(hex);
const sha256hex = async s => hex(await crypto.subtle.digest('SHA-256', te.encode(s)));
function safeEqual(a, b) {
  if (a.length !== b.length) return false;
  let d = 0; for (let i = 0; i < a.length; i++) d |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return d === 0;
}

/* Enlace firmado (SigV4 por parámetros de URL) para hablar con Backblaze B2 */
export async function presignUrl({ method, host, path, keyId, secret, region, amzDate, expires }) {
  const date = amzDate.slice(0, 8);
  const scope = `${date}/${region}/s3/aws4_request`;
  const q = {
    'X-Amz-Algorithm': 'AWS4-HMAC-SHA256',
    'X-Amz-Credential': `${keyId}/${scope}`,
    'X-Amz-Date': amzDate,
    'X-Amz-Expires': String(expires),
    'X-Amz-SignedHeaders': 'host',
  };
  const qs = Object.keys(q).sort().map(k => `${encodeURIComponent(k)}=${encodeURIComponent(q[k])}`).join('&');
  const canonical = [method, path, qs, `host:${host}`, '', 'host', 'UNSIGNED-PAYLOAD'].join('\n');
  const toSign = ['AWS4-HMAC-SHA256', amzDate, scope, await sha256hex(canonical)].join('\n');
  let k = await hmacRaw(te.encode('AWS4' + secret), date);
  k = await hmacRaw(k, region); k = await hmacRaw(k, 's3'); k = await hmacRaw(k, 'aws4_request');
  return `https://${host}${path}?${qs}&X-Amz-Signature=${hex(await hmacRaw(k, toSign))}`;
}
function b2Url(env, method, objectKey) {
  const amzDate = new Date().toISOString().replace(/[:-]|\.\d{3}/g, '');
  return presignUrl({
    method, host: B2_ENDPOINT, region: B2_ENDPOINT.split('.')[1],
    path: `/${B2_BUCKET}/${objectKey.split('/').map(encodeURIComponent).join('/')}`,
    keyId: env.B2_KEY_ID, secret: env.B2_APP_KEY, amzDate, expires: 300,
  });
}

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, HEAD, PUT, POST, DELETE, OPTIONS',
  'Access-Control-Allow-Headers': 'Authorization, Content-Type, Range, If-None-Match',
  'Access-Control-Expose-Headers': 'Content-Length, Content-Range, Accept-Ranges, ETag',
  'Access-Control-Max-Age': '86400',
};
const reply = (body, status = 200, extra = {}) => new Response(body, { status, headers: { ...CORS, 'Cache-Control': 'no-store', ...extra } });
const json = (obj, status = 200, extra = {}) => reply(JSON.stringify(obj), status, { 'Content-Type': 'application/json', ...extra });
class HttpError extends Error { constructor(status, msg) { super(msg); this.status = status; } }

const ID_RE = /^[A-Za-z0-9_-]{1,100}$/;
const UID_RE = /^[A-Za-z0-9_-]{1,64}$/;

/* Carpeta del usuario dentro del bucket */
function userId(env) {
  const u = (env.ALLOWED_USER_ID || 'orpheus').trim();
  if (!UID_RE.test(u)) throw new HttpError(500, 'ALLOWED_USER_ID no es válido');
  return u;
}

/* ---- Sesión: "expiración.firma" ---- */
async function makeSession(env) {
  if (!env.SIGN_SECRET) throw new HttpError(500, 'Falta configurar SIGN_SECRET');
  const exp = now() + SESSION_TTL;
  return { token: `${exp}.${await hmacHex(env.SIGN_SECRET, 'sess|' + exp)}`, exp };
}
async function auth(request, env) {
  const m = (request.headers.get('Authorization') || '').match(/^Bearer (\d{9,12})\.([0-9a-f]{64})$/);
  if (!m || !env.SIGN_SECRET) throw new HttpError(401, 'Falta iniciar sesión');
  if (+m[1] < now()) throw new HttpError(401, 'Sesión caducada');
  if (!safeEqual(m[2], await hmacHex(env.SIGN_SECRET, 'sess|' + m[1]))) throw new HttpError(401, 'Sesión no válida');
  return userId(env);
}

/* ---- Bloqueo de intentos fallidos (el contador vive en el bucket) ---- */
const authKey = uid => `${uid}/_auth.json`;
async function readAuth(env, uid) {
  const empty = { ips: {}, g: { n: 0, t0: 0, until: 0 } };
  try {
    const r = await fetch(await b2Url(env, 'GET', authKey(uid)));
    if (!r.ok) return empty;
    const j = await r.json();
    return { ips: j.ips && typeof j.ips === 'object' ? j.ips : {}, g: { ...empty.g, ...(j.g || {}) } };
  } catch (e) { return empty; }
}
const writeAuth = async (env, uid, st) => { try { await fetch(await b2Url(env, 'PUT', authKey(uid)), { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(st) }); } catch (e) {} };
const waitText = secs => { const m = Math.max(1, Math.ceil(secs / 60)); return `Demasiados intentos. Espera ${m} ${m === 1 ? 'minuto' : 'minutos'} e inténtalo de nuevo.`; };

const streamToken = (env, uid, id, exp) => hmacHex(env.SIGN_SECRET, `${uid}/${id}.${exp}`);
async function streamUrl(env, origin, uid, id) {
  const exp = now() + URL_TTL;
  return `${origin}/s/${uid}/${id}?e=${exp}&t=${await streamToken(env, uid, id, exp)}`;
}

/* ---- Biblioteca: un JSON con items y lists dentro del bucket ---- */
const libKey = uid => `${uid}/_library.json`;
function cleanRows(store, rows) {
  if (!Array.isArray(rows)) throw new HttpError(400, 'Datos no válidos');
  return rows.map(r => {
    if (!r || typeof r !== 'object' || !ID_RE.test(String(r.id || ''))) throw new HttpError(400, 'Datos no válidos');
    const row = { ...r };
    if (store === 'items') delete row.cover;            // las imágenes nunca van dentro de la biblioteca
    if (JSON.stringify(row).length > (store === 'lists' ? 300000 : 6000)) throw new HttpError(413, 'Elemento demasiado grande');
    return row;
  });
}
function cleanPrefs(p) {
  const out = {};
  if (!p || typeof p !== 'object') return out;
  if (typeof p.volume === 'number' && p.volume >= 0 && p.volume <= 1) out.volume = p.volume;
  if (typeof p.shuffle === 'boolean') out.shuffle = p.shuffle;
  if (['off', 'all', 'one'].includes(p.repeat)) out.repeat = p.repeat;
  if (typeof p.head === 'boolean') out.head = p.head;
  return out;
}
function cleanIds(ids) {
  if (!Array.isArray(ids) || ids.some(i => !ID_RE.test(String(i)))) throw new HttpError(400, 'Datos no válidos');
  return ids;
}

export default {
  async fetch(request, env) {
    try {
      if (request.method === 'OPTIONS') return reply(null, 204);
      const url = new URL(request.url);
      const p = url.pathname;
      let m;

      /* Reproducción: enlace temporal firmado, sin cabecera de sesión (el <audio> y las <img> no pueden mandarla) */
      if ((m = p.match(/^\/s\/([A-Za-z0-9_-]{1,64})\/([A-Za-z0-9_-]{1,100})$/)) && (request.method === 'GET' || request.method === 'HEAD')) {
        const [, uid, id] = m;
        const exp = parseInt(url.searchParams.get('e'), 10), t = url.searchParams.get('t') || '';
        if (!env.SIGN_SECRET) throw new HttpError(500, 'Falta configurar SIGN_SECRET');
        if (!exp || exp < now()) throw new HttpError(403, 'Enlace caducado');
        if (!safeEqual(t, await streamToken(env, uid, id, exp))) throw new HttpError(403, 'Enlace no válido');
        /* Las carátulas no cambian nunca: si ya están en la caché del borde se sirven desde ahí,
           sin tocar Backblaze (ahorra transacciones de descarga y datos). El audio sigue por streaming. */
        const isCover = id.startsWith('cov-') && request.method === 'GET';
        const cKey = isCover ? coverCacheKey(url.origin, uid, id) : null;
        if (isCover) { const hit = await cacheGet(cKey); if (hit) return hit; }
        const headers = {}; const range = request.headers.get('Range'); if (range) headers.Range = range;
        const up = await fetch(await b2Url(env, request.method, `${uid}/${id}`), { method: request.method, headers });
        if (up.status === 404) throw new HttpError(404, 'No existe');
        const out = {};
        for (const h of ['content-type', 'content-length', 'content-range', 'accept-ranges', 'etag', 'last-modified']) { const v = up.headers.get(h); if (v) out[h] = v; }
        if (!out['accept-ranges']) out['accept-ranges'] = 'bytes';
        if (isCover && up.status === 200) {
          const buf = await up.arrayBuffer();
          const h = { ...CORS, ...out, 'cache-control': `public, max-age=${COVER_CACHE_S}, immutable` };
          await cachePut(cKey, new Response(buf, { status: 200, headers: h }));
          return new Response(buf, { status: 200, headers: h });
        }
        return reply(request.method === 'HEAD' ? null : up.body, up.status, out);
      }

      /* Entrar con la contraseña */
      if (p === '/login' && request.method === 'POST') {
        if (!env.SIGN_SECRET) throw new HttpError(500, 'Falta configurar SIGN_SECRET');
        const luid = userId(env), t = now();
        const ih = (await hmacHex(env.SIGN_SECRET, 'ip|' + (request.headers.get('CF-Connecting-IP') || 'desconocida'))).slice(0, 20);
        const st = await readAuth(env, luid);
        const mine = st.ips[ih] || { n: 0, until: 0, t: 0 };
        if (mine.until > t) throw new HttpError(429, waitText(mine.until - t));
        if (st.g.until > t) throw new HttpError(429, waitText(st.g.until - t));
        const { password } = await request.json().catch(() => ({}));
        const a = await hmacHex('pw-check', String(password ?? '')), b = await hmacHex('pw-check', ACCESS_PASSWORD);
        if (!safeEqual(a, b)) {
          mine.n++; mine.t = t;
          if (mine.n >= MAX_FAILS) { mine.until = t + LOCK_S; mine.n = 0; }
          st.ips[ih] = mine;
          if (t - st.g.t0 > 3600) st.g = { n: 0, t0: t, until: 0 };
          st.g.n++;
          if (st.g.n >= GLOBAL_MAX) { st.g.until = t + LOCK_S; st.g.n = 0; st.g.t0 = t; }
          for (const k of Object.keys(st.ips)) if ((st.ips[k].t || 0) < t - 86400 && !(st.ips[k].until > t)) delete st.ips[k];
          await writeAuth(env, luid, st);
          await sleep(env.LOGIN_DELAY_MS ?? 800);
          throw new HttpError(401, 'Contraseña incorrecta');
        }
        if (st.ips[ih]) { delete st.ips[ih]; await writeAuth(env, luid, st); }
        return json(await makeSession(env));
      }

      /* Todo lo demás exige sesión */
      const uid = await auth(request, env);

      if (p === '/refresh' && request.method === 'POST') return json(await makeSession(env));

      if (p === '/sign' && request.method === 'POST') {
        const { id } = await request.json().catch(() => ({}));
        if (!ID_RE.test(id || '')) throw new HttpError(400, 'Id no válido');
        return json({ url: await streamUrl(env, url.origin, uid, id) });
      }
      if (p === '/sign-many' && request.method === 'POST') {
        const { ids } = await request.json().catch(() => ({}));
        if (!Array.isArray(ids) || ids.length > 120) throw new HttpError(400, 'Lista no válida');
        const urls = {};
        for (const id of cleanIds(ids)) urls[id] = await streamUrl(env, url.origin, uid, id);
        return json({ urls });
      }

      /* Biblioteca */
      if (p === '/library' && request.method === 'GET') {
        const inm = request.headers.get('If-None-Match') || '';
        const cKey = libCacheKey(url.origin, uid);
        const cached = await cacheGet(cKey);
        if (cached) {
          const cEtag = cached.headers.get('etag') || '';
          /* Caché del borde caliente: responde sin tocar Backblaze (ahorra Class B).
             La caché la actualiza /library/patch en cada cambio, así que está al día. */
          if (cEtag && inm === cEtag) return reply(null, 304, { ETag: cEtag });
          if (cEtag) return reply(await cached.text(), 200, { 'Content-Type': 'application/json', ETag: cEtag });
        }
        const b2Headers = {};
        if (inm && inm !== '"empty"') b2Headers['If-None-Match'] = inm;
        const g = await fetch(await b2Url(env, 'GET', libKey(uid)), { headers: b2Headers });
        if (g.status === 304) return reply(null, 304, { ETag: inm });
        if (g.status === 404) {
          const empty = JSON.stringify({ items: {}, lists: {} });
          await cachePut(cKey, new Response(empty, { headers: { 'Content-Type': 'application/json', ETag: '"empty"', 'Cache-Control': `public, max-age=${LIB_CACHE_S}` } }));
          if (inm === '"empty"') return reply(null, 304, { ETag: '"empty"' });
          return json({ items: {}, lists: {} }, 200, { ETag: '"empty"' });
        }
        if (!g.ok) throw new HttpError(502, `Backblaze respondió ${g.status}`);
        const etag = g.headers.get('etag') || '';
        const text = await g.text();
        if (etag) await cachePut(cKey, new Response(text, { headers: { 'Content-Type': 'application/json', ETag: etag, 'Cache-Control': `public, max-age=${LIB_CACHE_S}` } }));
        if (etag && inm === etag) return reply(null, 304, { ETag: etag });
        return reply(text, 200, { 'Content-Type': 'application/json', ...(etag ? { ETag: etag } : {}) });
      }
      if (p === '/library/patch' && request.method === 'POST') {
        const body = await request.json().catch(() => null);
        if (!body || typeof body !== 'object') throw new HttpError(400, 'Datos no válidos');
        const ops = {};
        for (const store of ['items', 'lists']) {
          const s = body[store] || {};
          ops[store] = { put: cleanRows(store, s.put || []), del: cleanIds(s.del || []) };
        }
        const prefs = cleanPrefs(body.prefs);
        const g = await fetch(await b2Url(env, 'GET', libKey(uid)));
        let doc = { items: {}, lists: {} };
        let baseEtag = '"empty"';
        if (g.status === 200) { baseEtag = g.headers.get('etag') || ''; try { doc = await g.json(); } catch (e) { throw new HttpError(500, 'El archivo de biblioteca está dañado; no se tocó'); } }
        else if (g.status !== 404) throw new HttpError(502, `Backblaze respondió ${g.status}`);
        for (const store of ['items', 'lists']) {
          doc[store] = doc[store] && typeof doc[store] === 'object' ? doc[store] : {};
          for (const row of ops[store].put) doc[store][row.id] = row;
          for (const id of ops[store].del) delete doc[store][id];
        }
        if (Object.keys(prefs).length) doc.prefs = { ...(doc.prefs && typeof doc.prefs === 'object' ? doc.prefs : {}), ...prefs };
        doc.updated = Date.now();
        const text = JSON.stringify(doc);
        if (text.length > MAX_LIB) throw new HttpError(413, 'La biblioteca es demasiado grande');
        const up = await fetch(await b2Url(env, 'PUT', libKey(uid)), { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: text });
        if (!up.ok) throw new HttpError(502, `Backblaze respondió ${up.status}: ${(await up.text()).slice(0, 200)}`);
        const etag = up.headers.get('etag') || '';
        if (etag) await cachePut(libCacheKey(url.origin, uid), new Response(text, { headers: { 'Content-Type': 'application/json', ETag: etag, 'Cache-Control': `public, max-age=${LIB_CACHE_S}` } }));
        return json({ ok: true, items: Object.keys(doc.items).length, lists: Object.keys(doc.lists).length, etag, base: baseEtag });
      }

      /* Archivos: audio y carátulas */
      if ((m = p.match(/^\/f\/([A-Za-z0-9_-]{1,100})$/))) {
        const key = `${uid}/${m[1]}`;
        if (request.method === 'PUT') {
          const len = parseInt(request.headers.get('Content-Length') || '0', 10);
          if (len > MAX_BYTES) throw new HttpError(413, 'Archivo demasiado grande');
          const body = await request.arrayBuffer();
          if (!body.byteLength) throw new HttpError(400, 'Archivo vacío');
          if (body.byteLength > MAX_BYTES) throw new HttpError(413, 'Archivo demasiado grande');
          const up = await fetch(await b2Url(env, 'PUT', key), {
            method: 'PUT', headers: { 'Content-Type': request.headers.get('Content-Type') || 'application/octet-stream' }, body,
          });
          if (!up.ok) throw new HttpError(502, `Backblaze respondió ${up.status}: ${(await up.text()).slice(0, 200)}`);
          return json({ ok: true });
        }
        if (request.method === 'HEAD') {
          const up = await fetch(await b2Url(env, 'HEAD', key), { method: 'HEAD' });
          return reply(null, up.status === 200 ? 200 : 404);
        }
        if (request.method === 'DELETE') {
          const up = await fetch(await b2Url(env, 'DELETE', key), { method: 'DELETE' });
          if (!up.ok && up.status !== 404) throw new HttpError(502, `Backblaze respondió ${up.status}`);
          return json({ ok: true });
        }
      }
      throw new HttpError(404, 'No encontrado');
    } catch (e) {
      if (e instanceof HttpError) return json({ error: e.message }, e.status);
      return json({ error: 'Error interno: ' + (e && e.message || e) }, 500);
    }
  },
};
