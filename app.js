// MatchSync v2 — front-end (GitHub Pages). Habla con la API de Supabase.
// La API vive en Supabase.
// Base fija oficial: ningún parámetro de URL puede redirigir la sesión.
const API_BASE = 'https://grpkajqzhiohaewhqgyh.supabase.co/functions/v1/matchsync-api';
// Subida de fotos: mismo mecanismo que seed.html (bucket público "avatars").
const SUPABASE_URL = 'https://grpkajqzhiohaewhqgyh.supabase.co';
const SUPABASE_ANON_KEY = 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6ImdycGthanF6aGlvaGFld2hxZ3loIiwicm9sZSI6ImFub24iLCJpYXQiOjE3OTY0OTk2MTAsImV4cCI6MjExMjA3NTYxMH0.kYc-1GVipdKkp7yRH5J6xuxa9Fopo5Nb-aGHmf0JdBw';

let tg = null;
let me = null;
let feed = [];
let current = null;
let currentMatch = null;
let chatTimer = null;
let toastTimer = null;
let matches = [];
let swipeBusy = false;
let sendBusy = false;
let actionBusy = false;
let chatMessages = [];
let chatHasMore = false;
let feedRemaining = null;
let feedResetAt = null;
let feedLimit = null;
const FEED_LIMIT = 32;

function $(id) { return document.getElementById(id); }
function esc(s) {
  return String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}
function toast(msg) {
  const el = $('toast');
  el.textContent = msg;
  el.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.remove('show'), 2600);
}
function authHeaders() {
  return {
    'content-type': 'application/json',
    ...(tg && tg.initData ? { 'x-telegram-init-data': tg.initData } : {}),
  };
}
async function api(path, options) {
  const ctrl = new AbortController(); const to = setTimeout(() => ctrl.abort(), 15000); let res; try { res = await fetch(`${API_BASE}${path}`, { ...(options || {}), headers: authHeaders(), signal: ctrl.signal }); } finally { clearTimeout(to); }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || ('Error ' + res.status));
  return data;
}
function hasTelegramAuth() { return !!(tg && tg.initData); }

// ---------- Vistas ----------
function showView(name) {
  document.querySelectorAll('.view').forEach((v) => v.classList.remove('active'));
  $('view-' + name).classList.add('active');
  document.querySelectorAll('.nav-btn').forEach((b) => b.classList.remove('active'));
  const navMap = { discover: 'navDiscover', matches: 'navMatches', profile: 'navProfile', chat: 'navMatches' };
  const navBtn = $(navMap[name]);
  if (navBtn) navBtn.classList.add('active');
  if (name !== 'chat') stopChatPolling();
  window.scrollTo(0, 0);
}

// ---------- Perfil ----------
async function loadProfile() {
  for (let intento = 0; intento < 3; intento++) {
  try {
    const data = await api('/profile');
    me = data.profile;
    try { localStorage.setItem('ms_me', JSON.stringify(me)); } catch (e) {}
    fillProfileForm(me);
    updateSyncPill();
    return me;
  } catch (e) {
    if (intento === 2) {
      toast('No se pudo cargar tu perfil. Cierra y abre MatchSync otra vez.');
      me = null;
      return null;
    }
    await new Promise((r) => setTimeout(r, 1200));
  }
  }
}
function fillProfileForm(p) {
  if (!p) return;
  $('fName').value = p.name || '';
  $('fAge').value = p.age ?? '';
  $('fGender').value = p.gender || '';
  $('fPreference').value = p.preference || '';
  $('fBio').value = p.bio || '';
  $('fInterests').value = (p.interests || []).join(', ');
  $('fFantasy').value = p.intimate_fantasy || '';
  $('fPhotos').value = (p.photos || []).join('\n');
  $('fLang').value = p.lang || 'es';
  $('fPaused').checked = !!p.is_paused;
}
function updateSyncPill() {
  if (!me) { $('syncPill').textContent = '♥ SYNC'; return; }
  const streakText = me.streak > 1 ? ` · 🔥 ${me.streak}` : '';
  $('syncPill').textContent = `♥ SYNC · ${me.name || ''}${streakText}`;
}
async function saveProfile(ev) {
  ev.preventDefault();
  const payload = {
    name: $('fName').value.trim() || (me && me.name) || '',
    age: $('fAge').value ? Number($('fAge').value) : (me && me.age) || null,
    gender: $('fGender').value || (me && me.gender) || null,
    preference: $('fPreference').value || (me && me.preference) || null,
    bio: $('fBio').value.trim(),
    interests: $('fInterests').value.split(',').map((s) => s.trim()).filter(Boolean),
    intimate_fantasy: $('fFantasy').value.trim() || null,
    photos: $('fPhotos').value.split('\n').map((s) => s.trim()).filter(Boolean).length ? $('fPhotos').value.split('\n').map((s) => s.trim()).filter(Boolean) : ((me && me.photos) || []),
    lang: $('fLang').value,
    is_paused: $('fPaused').checked,
  };
  try {
    const data = await api('/profile', { method: 'POST', body: JSON.stringify(payload) });
    me = data.profile;
    updateSyncPill();
    prefillQuickCreate();
    toast('Perfil guardado');
    if (me.age && me.gender && me.preference) { showView('discover'); loadFeed(); }
  } catch (e) {
    toast(e.message || 'No se pudo guardar');
  }
}
// ---------- Creación rápida (4 toques) ----------
const quickSel = { gender: null, preference: null };
function wireChips(containerId, key) {
  $(containerId).querySelectorAll('.chip').forEach((btn) => {
    btn.addEventListener('click', () => {
      quickSel[key] = btn.dataset.value; saveDraft();
      $(containerId).querySelectorAll('.chip').forEach((b) => b.classList.toggle('selected', b === btn));
    });
  });
}
function saveDraft() {
  try { localStorage.setItem('ms_draft', JSON.stringify({ name: $('qName').value, age: $('qAge').value, gender: quickSel.gender, preference: quickSel.preference })); } catch (e) {}
}
function loadDraft() {
  try { return JSON.parse(localStorage.getItem('ms_draft') || 'null'); } catch (e) { return null; }
}
function prefillQuickCreate() {
  if (me && Number(me.telegram_id)===960073862) $('adminPanel').classList.remove('hidden');
  const completo = !!(me && me.age && me.gender && me.preference);
  $('quickCreate').style.display = completo ? 'none' : '';
  $('profileForm').style.display = completo ? '' : 'none';
  const u = tg && tg.initDataUnsafe && tg.initDataUnsafe.user;
  if (me && me.name) $('qName').value = me.name;
  else if (u && u.first_name) $('qName').value = u.first_name;
  if (me && me.age) $('qAge').value = me.age;
  const draft = loadDraft();
  if (draft) {
    if (!$('qName').value && draft.name) $('qName').value = draft.name;
    if (!$('qAge').value && draft.age) $('qAge').value = draft.age;
    if (!quickSel.gender && draft.gender) quickSel.gender = draft.gender;
    if (!quickSel.preference && draft.preference) quickSel.preference = draft.preference;
  }
  [['qGender', 'gender'], ['qPreference', 'preference']].forEach(([id, key]) => {
    if (me && me[key]) {
      quickSel[key] = me[key];
      $(id).querySelectorAll('.chip').forEach((b) => b.classList.toggle('selected', b.dataset.value === quickSel[key]));
    }
  });
}
async function quickCreate() {
  const name = $('qName').value.trim();
  const age = Number($('qAge').value);
  if (!name) { toast('Escribe tu nombre'); return; }
  if (!age || age < 18 || age > 120) { toast('Pon tu edad (18+)'); return; }
  if (!quickSel.gender) { toast('Toca: Soy Hombre o Mujer'); return; }
  if (!quickSel.preference) { toast('Toca qué buscas'); return; }
  // La foto no bloquea crear el perfil: se puede agregar después en Mi Perfil.
  saveDraft();
  try {
    const newPhotos = $('fPhotos').value.split('\n').map((s) => s.trim()).filter(Boolean).slice(-6);
    const payload = { name, age, gender: quickSel.gender, preference: quickSel.preference };
    if (newPhotos.length) payload.photos = newPhotos; // merge: sin foto nueva, se conservan las de antes
    let data;
    try { data = await api('/profile', { method: 'POST', body: JSON.stringify(payload) }); }
    catch (e1) { await new Promise((r) => setTimeout(r, 1200)); data = await api('/profile', { method: 'POST', body: JSON.stringify(payload) }); }
    me = data.profile;
    if (!me.age || !me.gender || !me.preference) throw new Error('El perfil no se guardó completo. Toca crear otra vez.');
    try { localStorage.removeItem('ms_draft'); } catch (e) {}
    fillProfileForm(me);
    updateSyncPill();
    prefillQuickCreate();
    toast('Perfil creado 💘');
    showView('discover');
    loadFeed();
  } catch (e) {
    toast(e.message || 'No se pudo crear');
  }
}
function inviteFriends() {
  const url = 'https://t.me/share/url?url=' + encodeURIComponent('https://t.me/MatchSyncbot')
    + '&text=' + encodeURIComponent('💘 Entra a MatchSync y haz match conmigo');
  if (tg && tg.openTelegramLink) tg.openTelegramLink(url);
  else window.open(url, '_blank');
}
async function deleteAccount() {
  if (!confirm('¿Eliminar tu cuenta y todos tus datos? No se puede deshacer.')) return;
  try {
    await api('/profile', { method: 'DELETE' });
    toast('Cuenta eliminada');
    me = null;
    feed = [];
    prefillQuickCreate();
    showView('profile');
    renderTopCard();
  } catch (e) {
    toast(e.message || 'No se pudo eliminar');
  }
}

async function uploadProfilePhoto(originalFile) {
  const status = $('photoStatus');
  const qStatus = $('qPhotoStatus');
  const setStatus = (t) => {
    if (status) status.textContent = t;
    if (qStatus) qStatus.textContent = t;
  };
  const btn = $('btnUploadPhoto');
  if (!originalFile) return;
  // Nunca se rechaza por tamaño ni tipo: se comprime si se puede y,
  // si ya hay 6 fotos, la nueva reemplaza la más vieja (la primera).
  const current = $('fPhotos').value.split('\n').map((s) => s.trim()).filter(Boolean);
  if (btn) { btn.style.opacity = '0.6'; btn.style.pointerEvents = 'none'; }
  setStatus('Subiendo foto...');
  let etapa = 'comprimiendo';
  let file = originalFile;
  let compressed = false;
  try {
    let bmp;
    try { bmp = await createImageBitmap(originalFile, { imageOrientation: 'from-image' }); }
    catch (e1) {
      try { bmp = await createImageBitmap(originalFile); }
      catch (e2) {
        // iPhone/HEIC: el decodificador del sistema vía <img> suele abrirla.
        const url = URL.createObjectURL(originalFile);
        try { bmp = await new Promise((res, rej) => { const im = new Image(); im.onload = () => res(im); im.onerror = rej; im.src = url; }); }
        finally { URL.revokeObjectURL(url); }
      }
    }
    const w = bmp.width || bmp.naturalWidth, h = bmp.height || bmp.naturalHeight;
    if (!w || !h) throw new Error('sin dimensiones');
    const scale = Math.min(1, 1080 / Math.max(w, h));
    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.round(w * scale));
    canvas.height = Math.max(1, Math.round(h * scale));
    canvas.getContext('2d').drawImage(bmp, 0, 0, canvas.width, canvas.height);
    const blob = await new Promise(r => canvas.toBlob(r, 'image/jpeg', 0.8));
    if (blob && blob.size) { file = blob; compressed = true; }
  } catch (e) { /* no se pudo comprimir: sube el original tal cual */ }
  try {
    etapa = 'subiendo';
    const owner = (tg && tg.initDataUnsafe && tg.initDataUnsafe.user && tg.initDataUnsafe.user.id) || 'user';
    const extOf = (name, type) => {
      const m = String(name || '').toLowerCase().match(/\.([a-z0-9]{2,5})$/);
      if (m) return m[1];
      const byType = { 'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp', 'image/gif': 'gif', 'image/heic': 'heic', 'image/heif': 'heif' };
      return byType[type] || 'bin';
    };
    // Intento 1: comprimida JPEG (o el original con su tipo real).
    // Intento 2: el archivo original con su tipo/extensión reales (HEIC incluido).
    // Intento 3: el original como octet-stream, por si el bucket filtra tipos.
    const attempts = [];
    if (compressed) attempts.push({ body: file, type: 'image/jpeg', ext: 'jpg' });
    attempts.push({ body: originalFile, type: originalFile.type || 'application/octet-stream', ext: extOf(originalFile.name, originalFile.type) });
    attempts.push({ body: originalFile, type: 'application/octet-stream', ext: extOf(originalFile.name, originalFile.type) });
    let url = null;
    let lastErr = null;
    for (let i = 0; i < attempts.length && !url; i++) {
      const a = attempts[i];
      if (i > 0 && a.body === attempts[i - 1].body && a.type === attempts[i - 1].type) continue;
      const filename = `user-${owner}-${Date.now()}-${i}.${a.ext}`;
      try {
        const res = await fetch(`${SUPABASE_URL}/storage/v1/object/avatars/${filename}`, {
          method: 'POST',
          headers: { apikey: SUPABASE_ANON_KEY, Authorization: `Bearer ${SUPABASE_ANON_KEY}`, 'Content-Type': a.type },
          body: a.body,
        });
        if (!res.ok) {
          const txt = (await res.text().catch(() => '')).slice(0, 120);
          throw new Error('HTTP ' + res.status + (txt ? ' ' + txt : ''));
        }
        url = `${SUPABASE_URL}/storage/v1/object/public/avatars/${filename}`;
      } catch (e) { lastErr = e; }
    }
    if (!url) throw lastErr || new Error('sin respuesta del servidor de fotos');
    const photos = [...current.slice(-5), url];
    $('fPhotos').value = photos.join('\n');
    etapa = 'guardando';
    let saveErr = null;
    for (let i = 0; i < 2; i++) {
      try {
        const data = await api('/profile', { method: 'POST', body: JSON.stringify({ photos }) });
        me = data.profile;
        saveErr = null;
        break;
      } catch (e) {
        saveErr = e;
        if (i === 0) await new Promise(r => setTimeout(r, 900));
      }
    }
    if (saveErr) {
      // La foto SÍ subió: queda en el formulario y se guarda al tocar el botón.
      const quickVisible = $('quickCreate') && $('quickCreate').style.display !== 'none';
      setStatus(quickVisible
        ? 'Foto subida ✅ Completa tu perfil y toca Crear mi perfil.'
        : 'Foto subida ✅ Toca Guardar perfil para guardarla.');
    } else {
      setStatus(current.length >= 6 ? 'Foto subida y guardada ✅ (reemplazó la más vieja)' : 'Foto subida y guardada ✅');
    }
  } catch (e) {
    setStatus('Error foto (' + etapa + '): ' + (e && e.message || e));
  } finally {
    if (btn) { btn.style.opacity = ''; btn.style.pointerEvents = ''; }
    const input = $('fPhotoFile');
    if (input) input.value = '';
  }
}

// ---------- Feed ----------
function avatarHtml(p, cls) {
  const photo = (p.photos && p.photos[0]) || null;
  const initial = esc((p.name || '?').trim().charAt(0).toUpperCase());
  if (photo) {
    return `<img src="${esc(photo)}" alt="${esc(p.name || '')}" onerror="this.outerHTML='<div class=&quot;photo-initial&quot;>${initial}</div>'">`;
  }
  return `<div class="photo-initial">${initial}</div>`;
}
function updateFeedCounter() {
  const el = $('feedCounter');
  if (feedRemaining === null || feedRemaining === undefined) {
    el.classList.add('hidden');
    return;
  }
  const lim = feedLimit || FEED_LIMIT;
  el.textContent = `Perfiles de hoy: ${Math.max(0, lim - feedRemaining)}/${lim} · quedan ${feedRemaining}`;
  el.classList.remove('hidden');
}
function renderTopCard() {
  const stage = $('cardStage');
  current = feed[0] || null;
  updateFeedCounter();
  if (!current) {
    if (feedRemaining === 0) {
      const when = feedResetAt
        ? new Date(feedResetAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) : '';
      const lim = feedLimit || FEED_LIMIT;
      stage.innerHTML = `<div class="card glass empty-card">Ya viste tus ${lim}/${lim} perfiles ✨<br>${when ? `Vuelven más a las ${when}.` : 'Vuelve más tarde.'}</div>`;
    } else {
      stage.innerHTML = '<div class="card glass empty-card">No hay más perfiles por ahora ✨<br>Vuelve más tarde.</div>';
    }
    return;
  }
  const p = current;
  const online = p.is_online ? '<span class="online-badge">● En línea</span>' : '';
  const dist = (p.distance_miles !== undefined && p.distance_miles !== null) ? ` · a ${p.distance_miles} mi` : '';
  const fantasy = p.intimate_fantasy ? `<p class="card-fantasy">✦ ${esc(p.intimate_fantasy)}</p>` : '';
  const tags = (p.interests || []).slice(0, 6).map((t) => `<span class="tag">${esc(t)}</span>`).join('');
  stage.innerHTML = `
    <div class="card">
      <div class="photo-box">
        ${avatarHtml(p)}
        <div class="photo-top">
          <span class="sync-badge">SYNC ${p.sync_percent ?? ''}%</span>
          ${online}
        </div>
      </div>
      <div class="card-body">
        <h2 class="card-name">${esc(p.name)} <span class="age">${p.age ?? ''}</span></h2>
        <p class="card-meta">${p.gender === 'woman' ? 'Mujer' : p.gender === 'man' ? 'Hombre' : ''}${dist}</p>
        ${p.bio ? `<p class="card-bio">${esc(p.bio)}</p>` : ''}
        ${fantasy}
        <div class="tags">${tags}</div>
      </div>
    </div>`;
}
async function loadFeed() {
  const stage = $('cardStage');
  const notice = $('notice');
  notice.classList.add('hidden');
  stage.innerHTML = '<div class="card glass empty-card">Cargando perfiles...</div>';
  try {
    const data = await api('/feed');
    feed = data.feed || [];
    feedRemaining = data.limit_reached ? 0
      : (data.remaining !== undefined && data.remaining !== null ? data.remaining : null);
    feedResetAt = data.reset_at || null;
    if (data.limit) feedLimit = data.limit;
    if (data.streak !== undefined && me) {
      const prevStreak = me.streak || 0;
      me.streak = data.streak;
      updateSyncPill();
      if (data.streak !== prevStreak && [3, 7, 14, 30].includes(data.streak)) toast(`🔥 ¡Racha de ${data.streak} días!`);
    }
    if (data.profile_incomplete) {
      notice.innerHTML = 'Completa tu perfil (edad, género y qué buscas) para ver perfiles. <br><button class="btn-primary" type="button" onclick="document.getElementById(\'navProfile\').click()">Completar perfil</button>';
      notice.classList.remove('hidden');
    }
    if (data.limit_reached) {
      const when = data.reset_at ? new Date(data.reset_at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) : '';
      notice.textContent = `Llegaste al límite de 32 perfiles por 12 horas. Vuelve a las ${when}.`;
      notice.classList.remove('hidden');
    }
    renderTopCard();
  } catch (e) {
    feed = [];
    stage.innerHTML = `<div class="card glass empty-card">${esc(e.message || 'No se pudo cargar el feed')}</div>`;
  }
}
async function swipe(direction) {
  if (swipeBusy) return;
  if (!current) { toast('No hay perfil ahora'); return; }
  const target = current;
  swipeBusy = true;
  ['btnPass', 'btnSuper', 'btnLike'].forEach((id) => { $(id).disabled = true; });
  try {
    const data = await api('/swipe', {
      method: 'POST',
      body: JSON.stringify({ target_telegram_id: target.telegram_id, direction }),
    });
    feed.shift();
    if (data.remaining !== undefined && data.remaining !== null) feedRemaining = data.remaining;
    else if (feedRemaining !== null) feedRemaining = Math.max(0, feedRemaining - 1);
    if (data.reset_at) feedResetAt = data.reset_at;
    if (data.limit) feedLimit = data.limit;
    if (data.streak !== undefined && me) {
      const prevStreak = me.streak || 0;
      me.streak = data.streak;
      updateSyncPill();
      if (data.streak !== prevStreak && [3, 7, 14, 30].includes(data.streak)) toast(`🔥 ¡Racha de ${data.streak} días!`);
    }
    renderTopCard();
    if (!feed.length && feedRemaining > 0) loadFeed();
    if (data.matched && data.match) {
      $('matchText').textContent = `Tú y ${target.name} se gustaron · SYNC ${data.match.sync_percent}%`;
      currentMatch = { id: data.match.id, sync_percent: data.match.sync_percent, user: target };
      $('matchOverlay').classList.remove('hidden');
    }
  } catch (e) {
    toast(e.message || 'No se pudo registrar');
  } finally {
    swipeBusy = false;
    ['btnPass', 'btnSuper', 'btnLike'].forEach((id) => { $(id).disabled = false; });
  }
}

// ---------- Matches ----------
async function loadMatches() {
  const list = $('matchesList');
  if (!hasTelegramAuth()) { list.innerHTML = '<p class="muted">Abre MatchSync desde Telegram para ver tus matches.</p>'; return; }
  list.innerHTML = '<p class="muted">Cargando matches...</p>';
  try {
    const data = await api('/matches');
    matches = data.matches || [];
    if (!matches.length) {
      list.innerHTML = '<p class="muted">Aún no tienes matches. Sigue descubriendo 💘</p>';
      return;
    }
    list.innerHTML = matches.map((m) => {
      const u = m.user;
      const photo = (u.photos && u.photos[0]) || null;
      const initial = esc((u.name || '?').trim().charAt(0).toUpperCase());
      const av = photo
        ? `<span class="avatar-sm"><img src="${esc(photo)}" alt="" onerror="this.outerHTML='${initial}'"></span>`
        : `<span class="avatar-sm">${initial}</span>`;
      return `<button class="match-item" type="button" data-match-id="${esc(m.id)}">
        ${av}
        <span><span class="match-name">${esc(u.name)}${u.age ? ', ' + u.age : ''}</span><br>
        <span class="match-sub">${m.last_message ? (m.last_message.mine ? 'Tú: ' : '💬 ') + esc(m.last_message.body.slice(0, 40)) : 'SYNC ' + m.sync_percent + '% · toca para chatear'}</span></span>
      </button>`;
    }).join('');
    list.querySelectorAll('.match-item').forEach((btn) => {
      btn.addEventListener('click', () => {
        const m = matches.find((x) => x.id === btn.dataset.matchId);
        if (m) openChat(m);
      });
    });
  } catch (e) {
    list.innerHTML = `<p class="muted">${esc(e.message || 'No se pudieron cargar los matches.')}</p>`;
  }
}

// ---------- Chat ----------
function stopChatPolling() {
  if (chatTimer) { clearInterval(chatTimer); chatTimer = null; }
}
function mergeMessages(incoming) {
  const byId = new Map(chatMessages.map((m) => [m.id, m]));
  (incoming || []).forEach((m) => byId.set(m.id, m));
  chatMessages = [...byId.values()].sort((a, b) => new Date(a.created_at) - new Date(b.created_at));
}
function renderMessages(keepScroll) {
  const list = $('messagesList');
  const prevHeight = list.scrollHeight;
  const prevTop = list.scrollTop;
  if (!chatMessages.length) {
    list.innerHTML = '<p class="muted">Sin mensajes aún. ¡Saluda! 👋</p>';
    return;
  }
  const olderBtn = chatHasMore
    ? '<button id="btnOlder" class="btn-ghost" type="button">Cargar mensajes anteriores</button>' : '';
  list.innerHTML = olderBtn + chatMessages.map((m) => {
    const time = new Date(m.created_at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
    return `<div class="msg ${m.mine ? 'mine' : 'theirs'}">${esc(m.body)}<span class="msg-time">${time}</span></div>`;
  }).join('');
  const btn = $('btnOlder');
  if (btn) btn.addEventListener('click', loadOlderMessages);
  list.scrollTop = keepScroll ? prevTop + (list.scrollHeight - prevHeight) : list.scrollHeight;
}
async function loadMessages() {
  if (!currentMatch) return;
  const matchId = currentMatch.id;
  try {
    const data = await api(`/messages?match_id=${encodeURIComponent(matchId)}&limit=50`);
    if (!currentMatch || currentMatch.id !== matchId) return;
    if (!chatMessages.length) chatHasMore = !!data.has_more;
    mergeMessages(data.messages || []);
    renderMessages();
  } catch (e) {
    if (currentMatch && currentMatch.id === matchId && !chatMessages.length) {
      $('messagesList').innerHTML = `<p class="muted">${esc(e.message || 'No se pudieron cargar los mensajes.')}</p>`;
    }
  }
}
async function loadOlderMessages() {
  if (!currentMatch || !chatMessages.length || actionBusy) return;
  const matchId = currentMatch.id;
  actionBusy = true;
  try {
    const before = encodeURIComponent(chatMessages[0].created_at);
    const data = await api(`/messages?match_id=${encodeURIComponent(matchId)}&limit=50&before=${before}`);
    if (!currentMatch || currentMatch.id !== matchId) return;
    chatHasMore = !!data.has_more;
    mergeMessages(data.messages || []);
    renderMessages(true);
  } catch (e) {
    if (currentMatch && currentMatch.id === matchId) toast(e.message || 'No se pudieron cargar los mensajes.');
  } finally {
    actionBusy = false;
  }
}
function openChat(m) {
  currentMatch = m;
  $('chatName').textContent = m.user.name || 'Chat';
  $('chatSync').textContent = `SYNC ${m.sync_percent}%`;
  const photo = (m.user.photos && m.user.photos[0]) || null;
  const initial = (m.user.name || '?').trim().charAt(0).toUpperCase();
  $('chatAvatar').innerHTML = photo
    ? `<img src="${esc(photo)}" alt="" onerror="this.textContent='${esc(initial)}'">`
    : esc(initial);
  $('chatInput').value = '';
  chatMessages = [];
  chatHasMore = false;
  showView('chat');
  loadMessages();
  stopChatPolling();
  chatTimer = setInterval(loadMessages, 4000);
}
async function sendMessage() {
  if (sendBusy) return;
  const input = $('chatInput');
  const text = input.value.trim();
  if (!text || !currentMatch) return;
  const matchId = currentMatch.id;
  sendBusy = true;
  $('btnSend').disabled = true;
  try {
    await api('/messages', {
      method: 'POST',
      body: JSON.stringify({ match_id: matchId, body: text }),
    });
    if (currentMatch && currentMatch.id === matchId) {
      input.value = '';
      loadMessages();
    }
  } catch (e) {
    if (currentMatch && currentMatch.id === matchId) toast(e.message || 'No se pudo enviar');
  } finally {
    sendBusy = false;
    $('btnSend').disabled = false;
  }
}

// ---------- Reportar / bloquear ----------
function openReportSheet() {
  if (!current) { toast('No hay perfil ahora'); return; }
  $('reportTarget').textContent = `Sobre ${current.name} (${current.age ?? ''})`;
  $('reportSheet').classList.remove('hidden');
}
function closeReportSheet() { $('reportSheet').classList.add('hidden'); }
async function doReport() {
  if (!current || actionBusy) return;
  actionBusy = true;
  try {
    await api('/report', {
      method: 'POST',
      body: JSON.stringify({ target_telegram_id: current.telegram_id, reason: $('reportReason').value }),
    });
    toast('Reporte enviado');
    closeReportSheet();
    feed.shift();
    renderTopCard();
  } catch (e) {
    toast(e.message || 'No se pudo reportar');
  } finally {
    actionBusy = false;
  }
}
async function doBlock() {
  if (!current || actionBusy) return;
  actionBusy = true;
  try {
    await api('/block', { method: 'POST', body: JSON.stringify({ target_telegram_id: current.telegram_id }) });
    toast('Usuario bloqueado');
    closeReportSheet();
    feed.shift();
    renderTopCard();
  } catch (e) {
    toast(e.message || 'No se pudo bloquear');
  } finally {
    actionBusy = false;
  }
}
async function doBlockFromChat() {
  if (!currentMatch || !currentMatch.user || actionBusy) return;
  if (!confirm(`¿Bloquear a ${currentMatch.user.name || 'esta persona'}? Desaparecerá de tus matches y del feed.`)) return;
  actionBusy = true;
  const blockedId = currentMatch.user.telegram_id;
  const blockedMatchId = currentMatch.id;
  try {
    await api('/block', { method: 'POST', body: JSON.stringify({ target_telegram_id: blockedId }) });
    matches = matches.filter((m) => m.id !== blockedMatchId);
    feed = feed.filter((p) => p.telegram_id !== blockedId);
    currentMatch = null;
    chatMessages = [];
    stopChatPolling();
    toast('Usuario bloqueado');
    showView('matches');
    loadMatches();
  } catch (e) {
    toast(e.message || 'No se pudo bloquear');
  } finally {
    actionBusy = false;
  }
}

// ---------- Inicio ----------
function initTelegram() {
  if (window.Telegram && window.Telegram.WebApp) {
    tg = window.Telegram.WebApp;
    try { tg.ready(); tg.expand(); } catch (e) { /* no bloquea la app */ }
  }
}

function applyLanguage() {
  const lang = (tg && tg.initDataUnsafe && tg.initDataUnsafe.user && tg.initDataUnsafe.user.language_code) || navigator.language || 'en';
  if (String(lang).toLowerCase().startsWith('es')) return;
  const map = {'Descubrir':'Discover','Matches':'Matches','Mi Perfil':'My Profile','Crea tu perfil en 10 segundos':'Create your profile in 10 seconds','Tu nombre':'Your name','Tu edad':'Your age','Soy':'I am','Busco':'Looking for','Hombre':'Man','Mujer':'Woman','Hombres':'Men','Mujeres':'Women','Ambos':'Both','📷 Agregar mi foto de perfil':'📷 Add my profile photo','Crear mi perfil y ver perfiles':'Create my profile and see profiles','La bio la agregas cuando quieras.':'Add your bio whenever you want.','Eliminar mi cuenta':'Delete my account','Invitar amigos':'Invite friends','Reportar / bloquear':'Report / block'};
  document.querySelectorAll('*').forEach(el=>{ if(el.children.length===0 && map[el.textContent.trim()]) el.textContent=map[el.textContent.trim()]; });
}

async function init() {
  initTelegram();
  applyLanguage();
  $('navDiscover').addEventListener('click', () => { showView('discover'); loadFeed(); });
  $('navMatches').addEventListener('click', () => { showView('matches'); loadMatches(); });
  $('navProfile').addEventListener('click', () => { showView('profile'); });
  $('btnPass').addEventListener('click', () => swipe('pass'));
  $('btnSuper').addEventListener('click', () => swipe('super'));
  $('btnLike').addEventListener('click', () => swipe('like'));
  $('btnReport').addEventListener('click', openReportSheet);
  $('btnReportCancel').addEventListener('click', closeReportSheet);
  $('btnDoReport').addEventListener('click', doReport);
  $('btnDoBlock').addEventListener('click', doBlock);
  $('btnChatBack').addEventListener('click', () => { showView('matches'); loadMatches(); });
  $('btnChatBlock').addEventListener('click', doBlockFromChat);
  $('btnSend').addEventListener('click', sendMessage);
  $('chatInput').addEventListener('keydown', (e) => { if (e.key === 'Enter') sendMessage(); });
  $('btnInvite').addEventListener('click', inviteFriends);
  $('fPhotoFile').addEventListener('change', (e) => uploadProfilePhoto(e.target.files[0]));
  $('profileForm').addEventListener('submit', saveProfile);
  wireChips('qGender', 'gender');
  wireChips('qPreference', 'preference');
  $('btnQuickCreate').addEventListener('click', quickCreate);
  ['qName', 'qAge'].forEach((id) => $(id).addEventListener('input', saveDraft));
  $('btnDeleteAccount').addEventListener('click', deleteAccount);
  $('btnAdmin').addEventListener('click', async () => { const qtext = $('adminQ').value; const d = await api('/admin?q=' + encodeURIComponent(qtext||'')); $('adminOut').innerHTML = (d.users||[]).map(u=>`<p>${esc(u.name)} · ${u.telegram_id} <button data-admin-user="${u.telegram_id}">Ver chats</button></p>`).join('') + '<p>Reportes: ' + (d.reports||[]).length + '</p>'; document.querySelectorAll('[data-admin-user]').forEach(b=>b.addEventListener('click', async()=>{ const dd=await api('/admin?telegram_id='+b.dataset.adminUser); $('adminOut').innerHTML=(dd.messages||[]).map(m=>`<p>${esc(m.sender_telegram_id)}: ${esc(m.body)}</p>`).join('')||'Sin mensajes'; })); });
  $('btnMatchChat').addEventListener('click', () => {
    $('matchOverlay').classList.add('hidden');
    if (currentMatch) openChat(currentMatch);
  });
  $('btnMatchKeep').addEventListener('click', () => $('matchOverlay').classList.add('hidden'));

  // Sin Telegram no hay autenticación: se muestra igual la app con el aviso.
  if (!hasTelegramAuth()) {
    const notice = $('notice');
    notice.innerHTML = 'Para crear tu perfil, abre MatchSync desde Telegram.<br><a class="btn-primary" href="https://t.me/MatchSyncbot">Abrir en Telegram</a>';
    notice.classList.remove('hidden');
    $('cardStage').innerHTML = '<div class="card glass empty-card">Fuera de Telegram no hay perfiles.<br>Ábrela desde el bot 💘</div>';
    prefillQuickCreate();
    return;
  }
  // Auto-login: Telegram identifica la cuenta; si ya existe perfil, entra directo.
  try { const cached = JSON.parse(localStorage.getItem('ms_me') || 'null'); if (cached && cached.age && cached.gender && cached.preference) me = cached; } catch (e) {}
  await loadProfile();
  prefillQuickCreate();
  if (!me) {
    // No se pudo cargar: nunca pedir crear cuenta nueva por un fallo de red.
    showView('discover');
    $('cardStage').innerHTML = '<div class="card glass empty-card">No se pudo cargar tu cuenta.<br>Cierra y abre MatchSync otra vez.</div>';
    return;
  }
  if (!me.age || !me.gender || !me.preference) {
    showView('profile');
    toast('Crea tu perfil en 10 segundos');
    return;
  }
  showView('discover');
  loadFeed();
}
document.addEventListener('DOMContentLoaded', init);
