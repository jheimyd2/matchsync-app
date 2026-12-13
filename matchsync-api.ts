// MatchSync API v2 — Netlify Function (Node.js, sin dependencias externas)
// Variables de entorno (solo nombres): BOT_TOKEN, SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY
// Opcional: CORS_ORIGIN (por defecto https://jheimyd2.github.io), SEED_KEY (clave de /seed)
// Rutas (con el redirect de netlify.toml se llaman como /api/...):
//   GET    /profile   | POST /profile | DELETE /profile
//   GET    /feed
//   POST   /swipe
//   GET    /matches
//   GET    /messages?match_id=... | POST /messages
//   POST   /block | POST /report
//   POST   /seed  (clave en el body: { "seed_key": "...", "profiles": [...] })
//   DELETE /seed  (clave en el body: { "seed_key": "..." } — borra solo semillas)
//   GET    /health

import crypto from 'node:crypto';
import { Buffer } from 'node:buffer';
const process = { env: {
  SUPABASE_URL: Deno.env.get('SUPABASE_URL') || '',
  SUPABASE_SERVICE_ROLE_KEY: Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') || '',
  BOT_TOKEN: Deno.env.get('BOT_TOKEN') || '',
  SEED_KEY: Deno.env.get('SEED_KEY') || '',
  CORS_ORIGIN: Deno.env.get('CORS_ORIGIN') || '',
} };

const SUPABASE_URL = (process.env.SUPABASE_URL || '').replace(/\/$/, '');
const SUPABASE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY || '';
const BOT_TOKEN = process.env.BOT_TOKEN || '';
const CORS_ORIGIN = (process.env.CORS_ORIGIN && process.env.CORS_ORIGIN !== '*')
  ? process.env.CORS_ORIGIN : 'https://jheimyd2.github.io';

const FEED_LIMIT = 32; // perfiles por ventana
const FEED_WINDOW_MS = 12 * 60 * 60 * 1000; // 12 horas
const DIST_TENTHS = [4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20]; // 0.4 .. 2.0 millas
const MINI_APP_URL = 'https://jheimyd2.github.io/matchsync-app/';

// Aviso por el bot de Telegram. Nunca lanza: si falla, la petición sigue.
// Semillas (telegram_id negativo) no reciben avisos.
async function notifyTelegram(chatId, text) {
  const id = Number(chatId);
  if (!BOT_TOKEN || !id || id <= 0) return;
  try {
    await fetch(`https://api.telegram.org/bot${BOT_TOKEN}/sendMessage`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        chat_id: id,
        text,
        reply_markup: {
          inline_keyboard: [[{ text: '🚀 Launch MatchSync', web_app: { url: MINI_APP_URL } }]],
        },
      }),
    });
  } catch (e) { /* aviso opcional: no rompe swipe/mensaje */ }
}

// ---------- utilidades ----------
function httpError(status, message) { const e = new Error(message); e.status = status; return e; }
function q(params) { return new URLSearchParams(params).toString(); }
function shuffle(arr) {
  for (let i = arr.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [arr[i], arr[j]] = [arr[j], arr[i]];
  }
  return arr;
}
function cleanStr(v, max) {
  if (v === undefined || v === null) return null;
  const s = String(v).trim();
  return s ? s.slice(0, max) : null;
}
function cleanArr(v, maxItems, maxLen) {
  if (!Array.isArray(v)) return [];
  return [...new Set(v.map((x) => String(x).trim().toLowerCase()).filter(Boolean).map((x) => x.slice(0, maxLen)))].slice(0, maxItems);
}

// ---------- CORS ----------
function corsHeaders(event) {
  const origin = event.headers.origin || event.headers.Origin || '';
  const allowed = [CORS_ORIGIN, 'https://matchsync-sd4g.netlify.app'];
  return {
    'Access-Control-Allow-Origin': allowed.includes(origin) ? origin : CORS_ORIGIN,
    'Access-Control-Allow-Methods': 'GET,POST,PUT,PATCH,DELETE,OPTIONS',
    'Access-Control-Allow-Headers': 'authorization,content-type,x-telegram-init-data',
    'Access-Control-Max-Age': '86400',
  };
}
function respond(event, status, data) {
  return {
    statusCode: status,
    headers: { 'Content-Type': 'application/json; charset=utf-8', ...corsHeaders(event) },
    body: JSON.stringify(data),
  };
}
function ok(event, data, status = 200) { return respond(event, status, { ok: true, ...data }); }
function fail(event, status, message) { return respond(event, status, { ok: false, error: message }); }

// ---------- Supabase REST ----------
async function sb(path, { method = 'GET', body, headers = {} } = {}) {
  const res = await fetch(`${SUPABASE_URL}/rest/v1/${path}`, {
    method,
    headers: {
      apikey: SUPABASE_KEY,
      Authorization: `Bearer ${SUPABASE_KEY}`,
      'Content-Type': 'application/json',
      Prefer: 'return=representation',
      ...headers,
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let data = null;
  if (text) { try { data = JSON.parse(text); } catch { data = text; } }
  if (!res.ok) {
    const msg = data && typeof data === 'object' && data.message ? data.message : `Supabase HTTP ${res.status}`;
    const err = new Error(msg);
    err.status = res.status;
    throw err;
  }
  return data;
}

// ---------- Telegram initData ----------
function validateInitData(initData) {
  if (!BOT_TOKEN) throw httpError(500, 'BOT_TOKEN no configurado');
  if (!initData) throw httpError(401, 'Falta initData de Telegram');
  const params = new URLSearchParams(initData);
  const hash = params.get('hash');
  if (!hash) throw httpError(401, 'initData sin hash');
  const pairs = [];
  for (const [k, v] of params.entries()) if (k !== 'hash') pairs.push([k, v]);
  pairs.sort(([a], [b]) => a.localeCompare(b));
  const dataCheckString = pairs.map(([k, v]) => `${k}=${v}`).join('\n');
  const secretKey = crypto.createHmac('sha256', 'WebAppData').update(BOT_TOKEN).digest();
  const computed = crypto.createHmac('sha256', secretKey).update(dataCheckString).digest('hex');
  let valid = false;
  try {
    const a = Buffer.from(computed, 'hex');
    const b = Buffer.from(hash, 'hex');
    valid = a.length === b.length && crypto.timingSafeEqual(a, b);
  } catch { valid = false; }
  if (!valid) throw httpError(401, 'initData inválido');
  const authDate = Number(params.get('auth_date') || 0);
  if (!authDate || authDate - Date.now() / 1000 > 300 || Date.now() / 1000 - authDate > 86400) {
    throw httpError(401, 'initData expirado; cierra y vuelve a abrir la Mini App');
  }
  let user = null;
  try { user = JSON.parse(params.get('user') || 'null'); } catch { user = null; }
  if (!user || !user.id) throw httpError(401, 'initData sin usuario');
  return { id: Number(user.id), username: user.username || null, first_name: user.first_name || null };
}
function getTelegramUser(event) {
  const auth = event.headers.authorization || event.headers.Authorization || '';
  const initData =
    event.headers['x-telegram-init-data'] || event.headers['X-Telegram-Init-Data'] ||
    (auth.toLowerCase().startsWith('tma ') ? auth.slice(4) : null);
  return validateInitData(initData);
}

// ---------- Perfiles ----------
function publicProfile(p, extra = {}) {
  return {
    telegram_id: Number(p.telegram_id),
    name: p.name,
    age: p.age ?? null,
    gender: p.gender || null,
    preference: p.preference || null,
    bio: p.bio || '',
    interests: Array.isArray(p.interests) ? p.interests : [],
    intimate_fantasy: p.intimate_fantasy || null,
    photos: Array.isArray(p.photos) ? p.photos : [],
    lang: p.lang || 'es',
    ...extra,
  };
}
async function getProfileByTelegramId(id) {
  const rows = await sb(`profiles?${q({ telegram_id: `eq.${id}`, select: '*', limit: '1' })}`);
  return rows && rows[0] ? rows[0] : null;
}
async function ensureProfile(tg) {
  const existing = await getProfileByTelegramId(tg.id);
  if (existing) {
    await sb(`profiles?${q({ telegram_id: `eq.${tg.id}` })}`, {
      method: 'PATCH',
      body: { last_seen_at: new Date().toISOString() },
    });
    return { ...existing, last_seen_at: new Date().toISOString() };
  }
  const rows = await sb('profiles', {
    method: 'POST',
    body: { telegram_id: tg.id, name: tg.first_name || tg.username || 'MatchSync' },
  });
  return rows[0];
}
function canonicalPair(a, b) { return a < b ? [a, b] : [b, a]; }
async function findMatch(a, b) {
  const [x, y] = canonicalPair(a, b);
  const rows = await sb(`matches?${q({ user_a_telegram_id: `eq.${x}`, user_b_telegram_id: `eq.${y}`, select: '*', limit: '1' })}`);
  return rows && rows[0] ? rows[0] : null;
}
async function isBlockedEitherWay(a, b) {
  const [ab, ba] = await Promise.all([
    sb(`blocks?${q({ blocker_telegram_id: `eq.${a}`, blocked_telegram_id: `eq.${b}`, select: 'id', limit: '1' })}`),
    sb(`blocks?${q({ blocker_telegram_id: `eq.${b}`, blocked_telegram_id: `eq.${a}`, select: 'id', limit: '1' })}`),
  ]);
  return (ab && ab.length > 0) || (ba && ba.length > 0);
}
async function setMatchBlocked(a, b) {
  const m = await findMatch(a, b);
  if (m && m.status === 'active') {
    await sb(`matches?${q({ id: `eq.${m.id}` })}`, { method: 'PATCH', body: { status: 'blocked' } });
  }
  return m;
}
// Reciprocidad mutua estricta: mi preferencia acepta su género Y su preferencia acepta mi género.
function reciprocity(me, c) {
  if (!me.gender || !me.preference || !c.gender || !c.preference) return false;
  const mineOk = me.preference === 'both' || me.preference === c.gender;
  const theirsOk = c.preference === 'both' || c.preference === me.gender;
  return mineOk && theirsOk;
}
function syncPercent(me, c) {
  const mine = new Set((me.interests || []).map((x) => String(x).toLowerCase()));
  const shared = (c.interests || []).filter((x) => mine.has(String(x).toLowerCase())).length;
  return 90 + Math.min(8, shared * 2); // 90..98 según intereses mutuos
}
// is_online: ~6 de cada 10, sin dos true seguidos.
// Nota: 6/10 con no-adyacencia estricta es imposible (máx 5/10); se asigna el
// máximo posible sin dos seguidos, ~50%, repartido al azar.
function assignOnline(list) {
  const n = list.length;
  const target = Math.min(Math.round(n * 0.6), Math.ceil(n / 2));
  const idx = shuffle([...Array(n).keys()]);
  const chosen = new Set();
  for (const i of idx) {
    if (chosen.size >= target) break;
    if (chosen.has(i - 1) || chosen.has(i + 1)) continue;
    chosen.add(i);
  }
  list.forEach((p, i) => { p.is_online = chosen.has(i); });
}
// distance_miles: valores exactos 0.4..2.0 (17 valores), en orden aleatorio
// y sin que dos perfiles seguidos reciban valores consecutivos de la lista.
function assignDistances(list) {
  let pool = shuffle([...DIST_TENTHS]);
  let prev = null;
  list.forEach((p) => {
    if (!pool.length) pool = shuffle([...DIST_TENTHS]);
    let k = pool.findIndex((t) => prev === null || Math.abs(t - prev) !== 1);
    if (k === -1) {
      pool = shuffle([...DIST_TENTHS]);
      k = pool.findIndex((t) => Math.abs(t - prev) !== 1);
    }
    if (k === -1) k = 0;
    prev = pool.splice(k, 1)[0];
    p.distance_miles = prev / 10;
  });
}

// ---------- Handlers ----------
function parseBody(event) {
  if (!event.body) return {};
  try { return JSON.parse(event.body); } catch { throw httpError(400, 'JSON inválido'); }
}

async function handleProfileGet(tg) {
  const me = await ensureProfile(tg);
  return { profile: publicProfile(me) };
}
async function handleProfilePost(tg, body) {
  const me = await ensureProfile(tg);
  const patch = {};
  if (body.name !== undefined) {
    const name = cleanStr(body.name, 80);
    if (!name) throw httpError(400, 'El nombre es obligatorio');
    patch.name = name;
  }
  if (body.age !== undefined) {
    const age = body.age === null ? null : Number(body.age);
    if (age !== null && (!Number.isInteger(age) || age < 18 || age > 120)) {
      throw httpError(400, 'La edad debe ser 18 o más');
    }
    patch.age = age;
  }
  if (body.gender !== undefined) {
    if (body.gender !== null && !['man', 'woman'].includes(body.gender)) throw httpError(400, 'gender inválido');
    patch.gender = body.gender;
  }
  if (body.preference !== undefined) {
    if (body.preference !== null && !['man', 'woman', 'both'].includes(body.preference)) throw httpError(400, 'preference inválida');
    patch.preference = body.preference;
  }
  if (body.bio !== undefined) patch.bio = cleanStr(body.bio, 500) || '';
  if (body.interests !== undefined) patch.interests = cleanArr(body.interests, 12, 24);
  if (body.intimate_fantasy !== undefined) patch.intimate_fantasy = cleanStr(body.intimate_fantasy, 500);
  if (body.photos !== undefined) {
    if (!Array.isArray(body.photos) || body.photos.length > 6) throw httpError(400, 'photos: máximo 6');
    patch.photos = body.photos.map((x) => String(x).slice(0, 500));
  }
  if (body.lang !== undefined) {
    if (!['es', 'en'].includes(body.lang)) throw httpError(400, 'lang inválido');
    patch.lang = body.lang;
  }
  if (body.is_paused !== undefined) patch.is_paused = !!body.is_paused;
  if (Object.keys(patch).length === 0) throw httpError(400, 'Nada que actualizar');
  patch.last_seen_at = new Date().toISOString();
  const rows = await sb(`profiles?${q({ telegram_id: `eq.${me.telegram_id}` })}`, { method: 'PATCH', body: patch });
  return { profile: publicProfile(rows[0] || { ...me, ...patch }) };
}
async function handleProfileDelete(tg) {
  const me = await getProfileByTelegramId(tg.id);
  if (!me) return { deleted: false };
  await sb(`profiles?${q({ telegram_id: `eq.${tg.id}` })}`, { method: 'DELETE' });
  return { deleted: true };
}

async function handleFeed(tg) {
  const me = await ensureProfile(tg);
  if (!me.gender || !me.preference || !me.age) {
    return { feed: [], limit_reached: false, profile_incomplete: true, remaining: FEED_LIMIT, limit: FEED_LIMIT, reset_at: null };
  }
  const now = Date.now();
  const windowStart = new Date(now - FEED_WINDOW_MS).toISOString();
  const views = await sb(`feed_views?${q({
    viewer_telegram_id: `eq.${me.telegram_id}`,
    viewed_at: `gte.${windowStart}`,
    select: 'target_telegram_id,viewed_at',
    order: 'viewed_at.asc',
  })}`);
  if (views.length >= FEED_LIMIT) {
    const resetAt = new Date(new Date(views[0].viewed_at).getTime() + FEED_WINDOW_MS).toISOString();
    return { feed: [], limit_reached: true, remaining: 0, limit: FEED_LIMIT, reset_at: resetAt };
  }
  const remaining = FEED_LIMIT - views.length;
  const [allViews, mySwipes, blockedByMe, blockedMe, myMatches] = await Promise.all([
    sb(`feed_views?${q({ viewer_telegram_id: `eq.${me.telegram_id}`, select: 'target_telegram_id', limit: '1000' })}`),
    sb(`swipes?${q({ swiper_telegram_id: `eq.${me.telegram_id}`, select: 'target_telegram_id', limit: '1000' })}`),
    sb(`blocks?${q({ blocker_telegram_id: `eq.${me.telegram_id}`, select: 'blocked_telegram_id', limit: '1000' })}`),
    sb(`blocks?${q({ blocked_telegram_id: `eq.${me.telegram_id}`, select: 'blocker_telegram_id', limit: '1000' })}`),
    sb(`matches?${q({ or: `(user_a_telegram_id.eq.${me.telegram_id},user_b_telegram_id.eq.${me.telegram_id})`, status: 'eq.active', select: 'user_a_telegram_id,user_b_telegram_id', limit: '1000' })}`),
  ]);
  const viewedEver = new Set((allViews || []).map((v) => Number(v.target_telegram_id)));
  const swipedIds = new Set((mySwipes || []).map((s) => Number(s.target_telegram_id)));
  const blockedIds = new Set([
    ...(blockedByMe || []).map((b) => Number(b.blocked_telegram_id)),
    ...(blockedMe || []).map((b) => Number(b.blocker_telegram_id)),
  ]);
  const matchedIds = new Set(
    (myMatches || []).flatMap((m) => [Number(m.user_a_telegram_id), Number(m.user_b_telegram_id)])
      .filter((id) => id !== me.telegram_id),
  );
  const candidates = await sb(`profiles?${q({
    is_active: 'eq.true',
    is_paused: 'eq.false',
    telegram_id: `neq.${me.telegram_id}`,
    select: '*',
    order: 'last_seen_at.desc',
    limit: '1000',
  })}`);
  const eligible = (candidates || []).filter((c) => {
    const id = Number(c.telegram_id);
    if (swipedIds.has(id) || blockedIds.has(id) || matchedIds.has(id)) return false;
    if (!c.age) return false;
    return reciprocity(me, c);
  });
  const fresh = eligible.filter((c) => !viewedEver.has(Number(c.telegram_id)));
  const recycled = eligible.filter((c) => viewedEver.has(Number(c.telegram_id)));
  // No se escribe feed_views al cargar: el perfil cuenta solo al deslizar
  // (ver handleSwipe). Reabrir devuelve los mismos no deslizados.
  const picked = [...shuffle(fresh), ...shuffle(recycled)].slice(0, remaining);
  const feed = picked.map((c) => publicProfile(c, { sync_percent: syncPercent(me, c) }));
  assignOnline(feed);
  assignDistances(feed);
  const resetAt = views.length
    ? new Date(new Date(views[0].viewed_at).getTime() + FEED_WINDOW_MS).toISOString() : null;
  return { feed, limit_reached: false, remaining, limit: FEED_LIMIT, reset_at: resetAt };
}

async function handleSwipe(tg, body) {
  const me = await ensureProfile(tg);
  const targetId = Number(body.target_telegram_id);
  const direction = body.direction;
  if (!targetId || targetId === me.telegram_id) throw httpError(400, 'Destino inválido');
  if (!['like', 'pass', 'super'].includes(direction)) throw httpError(400, 'direction debe ser like, pass o super');
  const target = await getProfileByTelegramId(targetId);
  if (!target || !target.is_active || target.is_paused) throw httpError(404, 'Perfil no disponible');
  if (await isBlockedEitherWay(me.telegram_id, targetId)) throw httpError(403, 'Usuario bloqueado');
  const existing = await sb(`swipes?${q({ swiper_telegram_id: `eq.${me.telegram_id}`, target_telegram_id: `eq.${targetId}`, select: 'id', limit: '1' })}`);
  if (existing && existing.length) {
    const m = await findMatch(me.telegram_id, targetId);
    const ws = new Date(Date.now() - FEED_WINDOW_MS).toISOString();
    const used = await sb(`feed_views?${q({ viewer_telegram_id: `eq.${me.telegram_id}`, viewed_at: `gte.${ws}`, select: 'viewed_at', order: 'viewed_at.asc' })}`);
    return {
      already_swiped: true, matched: !!m,
      match: m ? { id: m.id, sync_percent: m.sync_percent } : null,
      remaining: Math.max(0, FEED_LIMIT - (used || []).length), limit: FEED_LIMIT,
      reset_at: used && used.length ? new Date(new Date(used[0].viewed_at).getTime() + FEED_WINDOW_MS).toISOString() : null,
    };
  }
  // El límite 32/12h se descuenta aquí, al deslizar, no al cargar el feed.
  const windowStart = new Date(Date.now() - FEED_WINDOW_MS).toISOString();
  const views = await sb(`feed_views?${q({
    viewer_telegram_id: `eq.${me.telegram_id}`,
    viewed_at: `gte.${windowStart}`,
    select: 'id,viewed_at',
    order: 'viewed_at.asc',
  })}`);
  if (views.length >= FEED_LIMIT) {
    const resetAt = new Date(new Date(views[0].viewed_at).getTime() + FEED_WINDOW_MS).toISOString();
    throw httpError(429, `Llegaste al límite de 32 perfiles por 12 horas. Vuelve a las ${new Date(resetAt).toLocaleTimeString('es', { hour: '2-digit', minute: '2-digit' })}.`);
  }
  try {
    await sb('swipes', { method: 'POST', body: { swiper_telegram_id: me.telegram_id, target_telegram_id: targetId, direction } });
  } catch (err) {
    if (err.status === 409) {
      const m = await findMatch(me.telegram_id, targetId);
      return { already_swiped: true, matched: !!m, match: m ? { id: m.id, sync_percent: m.sync_percent } : null };
    }
    throw err;
  }
  await sb('feed_views', {
    method: 'POST',
    body: { viewer_telegram_id: me.telegram_id, target_telegram_id: targetId },
  });
  let matched = null;
  let isNewMatch = false;
  if (direction === 'like' || direction === 'super') {
    const back = await sb(`swipes?${q({ swiper_telegram_id: `eq.${targetId}`, target_telegram_id: `eq.${me.telegram_id}`, direction: 'in.(like,super)', select: 'id', limit: '1' })}`);
    const seedLikesBack = target.is_seed && !me.is_seed
      && (Math.abs((me.telegram_id * 31 + targetId * 17) % 100) < (direction === 'super' ? 60 : 30));
    if ((back && back.length) || seedLikesBack) {
      const [a, b] = canonicalPair(me.telegram_id, targetId);
      try {
        const rows = await sb('matches', {
          method: 'POST',
          body: { user_a_telegram_id: a, user_b_telegram_id: b, sync_percent: syncPercent(me, target), status: 'active' },
        });
        matched = rows[0];
        isNewMatch = true;
      } catch (err) {
        if (err.status !== 409) throw err;
        matched = await findMatch(me.telegram_id, targetId); // like simultáneo: el match ya existe
      }
    }
  }
  if (isNewMatch) {
    const text = '🔥 ¡Nuevo match en MatchSync! Abre la app para chatear.';
    await Promise.allSettled([
      me.is_seed ? null : notifyTelegram(me.telegram_id, text),
      target.is_seed ? null : notifyTelegram(targetId, text),
    ]);
  }
  const usedAfter = views.length + 1;
  const oldest = views.length ? views[0].viewed_at : new Date().toISOString();
  return {
    matched: !!matched,
    match: matched ? { id: matched.id, sync_percent: matched.sync_percent, user: publicProfile(target) } : null,
    remaining: Math.max(0, FEED_LIMIT - usedAfter),
    limit: FEED_LIMIT,
    reset_at: new Date(new Date(oldest).getTime() + FEED_WINDOW_MS).toISOString(),
  };
}

async function handleMatches(tg) {
  const me = await ensureProfile(tg);
  const rows = await sb(`matches?${q({
    or: `(user_a_telegram_id.eq.${me.telegram_id},user_b_telegram_id.eq.${me.telegram_id})`,
    status: 'eq.active',
    select: '*',
    order: 'created_at.desc',
    limit: '100',
  })}`);
  const otherIds = [...new Set((rows || []).map((m) =>
    Number(m.user_a_telegram_id) === me.telegram_id ? Number(m.user_b_telegram_id) : Number(m.user_a_telegram_id)))];
  let profilesById = {};
  if (otherIds.length) {
    const profs = await sb(`profiles?${q({ telegram_id: `in.(${otherIds.join(',')})`, select: '*' })}`);
    profilesById = Object.fromEntries((profs || []).map((p) => [Number(p.telegram_id), p]));
  }
  let lastByMatch = {};
  if (rows && rows.length) {
    const msgs = await sb(`messages?${q({ match_id: `in.(${rows.map((m) => m.id).join(',')})`, select: 'match_id,sender_telegram_id,body,created_at', order: 'created_at.desc', limit: '500' })}`);
    (msgs || []).forEach((msg) => { if (!lastByMatch[msg.match_id]) lastByMatch[msg.match_id] = msg; });
  }
  const matches = (rows || []).map((m) => {
    const otherId = Number(m.user_a_telegram_id) === me.telegram_id
      ? Number(m.user_b_telegram_id) : Number(m.user_a_telegram_id);
    return {
      id: m.id,
      sync_percent: m.sync_percent,
      created_at: m.created_at,
      last_message: lastByMatch[m.id] ? {
        body: lastByMatch[m.id].body,
        mine: Number(lastByMatch[m.id].sender_telegram_id) === me.telegram_id,
        created_at: lastByMatch[m.id].created_at,
      } : null,
      user: profilesById[otherId] ? publicProfile(profilesById[otherId]) : null,
    };
  }).filter((m) => m.user);
  return { matches };
}

async function getActiveMatchFor(tg, matchId) {
  const rows = await sb(`matches?${q({ id: `eq.${matchId}`, select: '*', limit: '1' })}`);
  const m = rows && rows[0] ? rows[0] : null;
  if (!m) throw httpError(404, 'Match no encontrado');
  if (m.status !== 'active') throw httpError(403, 'Este match ya no está activo');
  const meId = tg.id;
  if (Number(m.user_a_telegram_id) !== meId && Number(m.user_b_telegram_id) !== meId) {
    throw httpError(403, 'No participas en este match');
  }
  const otherId = Number(m.user_a_telegram_id) === meId ? Number(m.user_b_telegram_id) : Number(m.user_a_telegram_id);
  if (await isBlockedEitherWay(meId, otherId)) throw httpError(403, 'Usuario bloqueado');
  return { match: m, otherId };
}
async function handleMessagesGet(tg, query) {
  const matchId = query.match_id;
  if (!matchId) throw httpError(400, 'Falta match_id');
  const { match } = await getActiveMatchFor(tg, matchId);
  const pageSize = Math.min(Math.max(Number(query.limit) || 50, 1), 50);
  const params = {
    match_id: `eq.${match.id}`, select: '*', order: 'created_at.desc', limit: String(pageSize + 1),
  };
  if (query.before) params.created_at = `lt.${query.before}`;
  const rowsDesc = await sb(`messages?${q(params)}`);
  const hasMore = (rowsDesc || []).length > pageSize;
  const rows = (rowsDesc || []).slice(0, pageSize).reverse();
  return {
    match_id: match.id,
    has_more: hasMore,
    messages: rows.map((r) => ({
      id: r.id,
      sender_telegram_id: Number(r.sender_telegram_id),
      body: r.body,
      created_at: r.created_at,
      mine: Number(r.sender_telegram_id) === tg.id,
    })),
  };
}
async function handleMessagesPost(tg, body) {
  const matchId = body.match_id;
  const text = cleanStr(body.body, 2000);
  if (!matchId) throw httpError(400, 'Falta match_id');
  if (!text) throw httpError(400, 'El mensaje no puede estar vacío');
  const { match, otherId } = await getActiveMatchFor(tg, matchId);
  // Anti-spam: máximo 10 mensajes por minuto por usuario.
  const oneMinAgo = new Date(Date.now() - 60 * 1000).toISOString();
  const recent = await sb(`messages?${q({ sender_telegram_id: `eq.${tg.id}`, created_at: `gte.${oneMinAgo}`, select: 'id', limit: '20' })}`);
  if (recent && recent.length >= 10) throw httpError(429, 'Vas muy rápido, espera un minuto');
  // Anti-spam: no repetir el mismo mensaje seguido.
  const last = await sb(`messages?${q({ match_id: `eq.${match.id}`, sender_telegram_id: `eq.${tg.id}`, select: 'body', order: 'created_at.desc', limit: '1' })}`);
  if (last && last[0] && last[0].body === text) throw httpError(429, 'Mensaje duplicado');
  const rows = await sb('messages', {
    method: 'POST',
    body: { match_id: match.id, sender_telegram_id: tg.id, body: text },
  });
  const r = rows[0];
  if (otherId !== tg.id && otherId > 0) {
    const recipient = await getProfileByTelegramId(otherId).catch(() => null);
    if (!recipient || !recipient.is_seed) {
      await notifyTelegram(otherId, '💬 Tienes un mensaje nuevo en MatchSync.');
    }
  }
  return { message: { id: r.id, sender_telegram_id: Number(r.sender_telegram_id), body: r.body, created_at: r.created_at, mine: true } };
}

async function handleBlock(tg, body) {
  const me = await ensureProfile(tg);
  const targetId = Number(body.target_telegram_id);
  if (!targetId || targetId === me.telegram_id) throw httpError(400, 'Destino inválido');
  const target = await getProfileByTelegramId(targetId);
  if (!target) throw httpError(404, 'Perfil no encontrado');
  const existing = await sb(`blocks?${q({ blocker_telegram_id: `eq.${me.telegram_id}`, blocked_telegram_id: `eq.${targetId}`, select: 'id', limit: '1' })}`);
  if (!existing || !existing.length) {
    await sb('blocks', { method: 'POST', body: { blocker_telegram_id: me.telegram_id, blocked_telegram_id: targetId } });
  }
  await setMatchBlocked(me.telegram_id, targetId);
  return { blocked: true };
}
// POST /seed — crea perfiles de prueba (is_seed = true). No usa initData de
// Telegram: se protege con una clave. El body espera:
//   { "seed_key": "<valor de la variable SEED_KEY en Netlify>", "profiles": [...] }
// Cada perfil: { name, age, gender, preference, bio, interests, intimate_fantasy,
// photos, lang, telegram_id? } — si falta telegram_id se asigna uno negativo al azar.
async function handleSeed(body) {
  const key = body.seed_key;
  if (!process.env.SEED_KEY || !key || key !== process.env.SEED_KEY) {
    throw httpError(403, 'Clave de seed inválida');
  }
  const profiles = body.profiles;
  if (!Array.isArray(profiles) || !profiles.length || profiles.length > 50) {
    throw httpError(400, 'profiles debe ser un arreglo de 1 a 50 perfiles');
  }
  const rows = [];
  for (const p of profiles) {
    const name = cleanStr(p.name, 80);
    if (!name) throw httpError(400, 'Cada perfil necesita name');
    const age = p.age === undefined || p.age === null ? null : Number(p.age);
    if (age !== null && (!Number.isInteger(age) || age < 18 || age > 120)) {
      throw httpError(400, 'La edad debe ser 18 o más');
    }
    if (p.gender !== undefined && p.gender !== null && !['man', 'woman'].includes(p.gender)) {
      throw httpError(400, 'gender inválido');
    }
    if (p.preference !== undefined && p.preference !== null && !['man', 'woman', 'both'].includes(p.preference)) {
      throw httpError(400, 'preference inválida');
    }
    const telegramId = p.telegram_id !== undefined && p.telegram_id !== null
      ? Number(p.telegram_id)
      : -(1000000000 + Math.floor(Math.random() * 8999999999));
    rows.push({
      telegram_id: telegramId,
      name,
      age,
      gender: p.gender || null,
      preference: p.preference || null,
      bio: cleanStr(p.bio, 500) || '',
      interests: cleanArr(p.interests, 12, 24),
      intimate_fantasy: cleanStr(p.intimate_fantasy, 500),
      photos: Array.isArray(p.photos) ? p.photos.map((x) => String(x).slice(0, 500)).slice(0, 6) : [],
      lang: ['es', 'en'].includes(p.lang) ? p.lang : 'es',
      is_seed: true,
      is_active: true,
    });
  }
  const created = await sb('profiles?on_conflict=telegram_id', {
    method: 'POST',
    body: rows,
    headers: { Prefer: 'resolution=merge-duplicates,return=representation' },
  });
  return {
    created: created.length,
    profiles: created.map((r) => ({ telegram_id: Number(r.telegram_id), name: r.name })),
  };
}

// DELETE /seed — borra SOLO los perfiles semilla (is_seed = true) y sus fotos
// del bucket "avatars". Los usuarios reales tienen is_seed = false y NO se tocan.
// Se protege con la misma clave: { "seed_key": "<SEED_KEY>" }.
async function handleSeedDelete(body) {
  const key = body.seed_key;
  if (!process.env.SEED_KEY || !key || key !== process.env.SEED_KEY) {
    throw httpError(403, 'Clave de seed inválida');
  }
  const seeds = await sb('profiles?is_seed=eq.true&select=telegram_id,photos&limit=1000');
  const names = new Set();
  for (const s of seeds || []) {
    for (const url of (Array.isArray(s.photos) ? s.photos : [])) {
      const m = String(url).match(/\/storage\/v1\/object\/public\/avatars\/(.+)$/);
      if (m) names.add(decodeURIComponent(m[1]));
    }
  }
  let deletedPhotos = 0;
  const files = [...names];
  if (files.length) {
    const res = await fetch(`${SUPABASE_URL}/storage/v1/object/avatars`, {
      method: 'POST',
      headers: {
        apikey: process.env.SUPABASE_SERVICE_ROLE_KEY,
        Authorization: `Bearer ${process.env.SUPABASE_SERVICE_ROLE_KEY}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ prefixes: files }),
    });
    if (!res.ok) throw httpError(502, 'No se pudieron borrar las fotos del bucket');
    deletedPhotos = files.length;
  }
  await sb('profiles?is_seed=eq.true', { method: 'DELETE' });
  return { deleted_profiles: (seeds || []).length, deleted_photos: deletedPhotos };
}

async function handleReport(tg, body) {
  const me = await ensureProfile(tg);
  const targetId = Number(body.target_telegram_id);
  const reason = body.reason;
  if (!targetId || targetId === me.telegram_id) throw httpError(400, 'Destino inválido');
  if (!['spam', 'contenido inapropiado', 'perfil falso', 'acoso', 'otro'].includes(reason)) {
    throw httpError(400, 'reason inválido');
  }
  const target = await getProfileByTelegramId(targetId);
  if (!target) throw httpError(404, 'Perfil no encontrado');
  await sb('reports', {
    method: 'POST',
    body: { reporter_telegram_id: me.telegram_id, reported_telegram_id: targetId, reason },
  });
  // El reporte también bloquea de inmediato: elimina el match y oculta al usuario.
  const existing = await sb(`blocks?${q({ blocker_telegram_id: `eq.${me.telegram_id}`, blocked_telegram_id: `eq.${targetId}`, select: 'id', limit: '1' })}`);
  if (!existing || !existing.length) {
    await sb('blocks', { method: 'POST', body: { blocker_telegram_id: me.telegram_id, blocked_telegram_id: targetId } });
  }
  await setMatchBlocked(me.telegram_id, targetId);
  return { reported: true };
}


const ADMIN_ID = 960073862;
async function handleAdmin(tg, params) {
  if (tg.id !== ADMIN_ID) throw httpError(403, 'Solo admin');
  const qtext = String(params.q || '').trim();
  const users = await sb(`profiles?${q({ select: 'telegram_id,name,age,gender,preference,is_seed,last_seen_at', order: 'last_seen_at.desc', limit: '50' })}`);
  const filtered = qtext ? (users||[]).filter(u=>String(u.telegram_id).includes(qtext)||String(u.name||'').toLowerCase().includes(qtext.toLowerCase())) : users;
  let messages = [];
  if (params.telegram_id) {
    const id = Number(params.telegram_id);
    const ms = await sb(`matches?${q({ or: `(user_a_telegram_id.eq.${id},user_b_telegram_id.eq.${id})`, select: 'id', limit: '100' })}`); messages = ms && ms.length ? await sb(`messages?${q({ match_id: `in.(${ms.map(m=>m.id).join(',')})`, select: '*', order: 'created_at.desc', limit: '100' })}`) : [];
  }
  const reports = await sb(`reports?${q({ select: '*', order: 'created_at.desc', limit: '50' })}`).catch(()=>[]);
  return { users: filtered, messages, reports };
}

// ---------- Router ----------
const handler = async (event) => {
  try {
    if (event.httpMethod === 'OPTIONS') {
      return { statusCode: 204, headers: corsHeaders(event), body: '' };
    }
    let path = (event.path || '/').replace(/\/$/, '') || '/';
    path = path.replace(/^\/.netlify\/functions\/api/, '').replace(/^\/api/, '') || '/';
    const method = event.httpMethod;

    if (path === '/' || path === '/health') {
      return ok(event, { service: 'matchsync-api-v2', time: new Date().toISOString() });
    }
    // /seed no usa initData: se protege con seed_key (ver handleSeed).
    if (path === '/seed' && method === 'POST') return ok(event, await handleSeed(parseBody(event)));
    if (path === '/seed' && method === 'DELETE') return ok(event, await handleSeedDelete(parseBody(event)));
    const tg = getTelegramUser(event);

    if (path === '/profile' && method === 'GET') return ok(event, await handleProfileGet(tg));
    if (path === '/profile' && method === 'POST') return ok(event, await handleProfilePost(tg, parseBody(event)));
    if (path === '/profile' && method === 'DELETE') return ok(event, await handleProfileDelete(tg));
    if (path === '/feed' && method === 'GET') return ok(event, await handleFeed(tg));
    if (path === '/swipe' && method === 'POST') return ok(event, await handleSwipe(tg, parseBody(event)));
    if (path === '/matches' && method === 'GET') return ok(event, await handleMatches(tg));
    if (path === '/messages' && method === 'GET') {
      return ok(event, await handleMessagesGet(tg, event.queryStringParameters || {}));
    }
    if (path === '/messages' && method === 'POST') return ok(event, await handleMessagesPost(tg, parseBody(event)));
    if (path === '/block' && method === 'POST') return ok(event, await handleBlock(tg, parseBody(event)));
    if (path === '/admin' && method === 'GET') return ok(event, await handleAdmin(tg, event.queryStringParameters || {}));
    if (path === '/report' && method === 'POST') return ok(event, await handleReport(tg, parseBody(event)));

    return fail(event, 404, 'Ruta no encontrada');
  } catch (err) {
    const status = err.status || 500;
    console.error('MatchSync v2 error', status, err.message);
    return fail(event, status, status >= 500 ? 'Error interno de MatchSync' : err.message);
  }
};

// ---------- Supabase Edge: adaptador + webhook del bot ----------
async function handleTelegramWebhook(body) {
  try {
    const msg = body && body.message;
    const text = msg && typeof msg.text === 'string' ? msg.text.trim() : '';
    if (msg && (text === '/start' || text.startsWith('/start ') || text === '/help')) {
      await fetch(`https://api.telegram.org/bot${BOT_TOKEN}/sendMessage`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ chat_id: msg.chat.id, text: 'ENTER:\n\n👇 👇 👇 👇 👇 👇' }),
      });
    }
  } catch (e) { /* siempre 200 a Telegram */ }
  return { ok: true };
}
Deno.serve(async (req) => {
  const url = new URL(req.url);
  let path = url.pathname.replace(/^\/functions\/v1\/matchsync-api/, '').replace(/^\/matchsync-api/, '') || '/';
  const rawBody = req.method === 'GET' || req.method === 'OPTIONS' ? '' : await req.text();
  if (path === '/telegram/webhook' && req.method === 'POST') {
    let body = {}; try { body = JSON.parse(rawBody || '{}'); } catch { body = {}; }
    return new Response(JSON.stringify(await handleTelegramWebhook(body)), {
      headers: { 'content-type': 'application/json' },
    });
  }
  const headers = {};
  req.headers.forEach((v, k) => { headers[k.toLowerCase()] = v; });
  const event = {
    httpMethod: req.method,
    path,
    headers,
    queryStringParameters: Object.fromEntries(url.searchParams.entries()),
    body: rawBody,
  };
  const res = await handler(event);
  return new Response(res.body || '', { status: res.statusCode, headers: res.headers || {} });
});
