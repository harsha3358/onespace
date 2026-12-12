// OneSpace web app. A full end-to-end-encrypted client: files are encrypted in this
// browser before upload and decrypted after download. The server never sees plaintext.
// Crypto is byte-compatible with onespace_client/crypto.py.

const API = '/api/v1';
const CHUNK = 4 * 1024 * 1024;
const te = new TextEncoder();
const td = new TextDecoder();

const state = {
  token: localStorage.getItem('onespace.token'),
  mk: null, keys: null, me: null,
  route: { name: 'files', id: 'root' },
  items: [], cursor: 0, online: true, conflicts: 0, watching: false, ops: [],
};

class AppError extends Error {
  constructor(code, message, data) { super(message); this.code = code; this.data = data; }
}

// ======================================================================= DOM helpers
function h(tag, attrs = {}, ...kids) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v == null || v === false) continue;
    if (k === 'class') el.className = v;
    else if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
    else if (k === 'html') el.innerHTML = v; // only ever used with static strings
    else el.setAttribute(k, v === true ? '' : v);
  }
  for (const kid of kids.flat()) if (kid != null && kid !== false) el.append(kid.nodeType ? kid : String(kid));
  return el;
}
const $ = (sel) => document.querySelector(sel);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const ICONS = {
  files: '<path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/>',
  recent: '<circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/>',
  favorites: '<path d="m12 3 2.7 5.6 6.1.9-4.4 4.3 1 6.1L12 17l-5.4 2.9 1-6.1L3.2 9.5l6.1-.9z"/>',
  conflicts: '<path d="M12 3 2 20h20z"/><path d="M12 10v4M12 17h.01"/>',
  trash: '<path d="M4 7h16M9 7V4h6v3M6 7l1 13h10l1-13"/>',
  devices: '<rect x="3" y="4" width="13" height="10" rx="1.5"/><path d="M1 17h17"/><rect x="18" y="8" width="5" height="11" rx="1"/>',
  activity: '<path d="M3 12h4l3-8 4 16 3-8h4"/>',
  storage: '<ellipse cx="12" cy="6" rx="8" ry="3"/><path d="M4 6v12c0 1.7 3.6 3 8 3s8-1.3 8-3V6M4 12c0 1.7 3.6 3 8 3s8-1.3 8-3"/>',
  settings: '<circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.7 1.7 0 0 0 .3 1.8l.1.1a2 2 0 1 1-2.8 2.8l-.1-.1a1.7 1.7 0 0 0-1.8-.3 1.7 1.7 0 0 0-1 1.5V21a2 2 0 1 1-4 0v-.1a1.7 1.7 0 0 0-1.1-1.5 1.7 1.7 0 0 0-1.8.3l-.1.1a2 2 0 1 1-2.8-2.8l.1-.1a1.7 1.7 0 0 0 .3-1.8 1.7 1.7 0 0 0-1.5-1H3a2 2 0 1 1 0-4h.1a1.7 1.7 0 0 0 1.5-1.1 1.7 1.7 0 0 0-.3-1.8l-.1-.1a2 2 0 1 1 2.8-2.8l.1.1a1.7 1.7 0 0 0 1.8.3H9a1.7 1.7 0 0 0 1-1.5V3a2 2 0 1 1 4 0v.1a1.7 1.7 0 0 0 1 1.5 1.7 1.7 0 0 0 1.8-.3l.1-.1a2 2 0 1 1 2.8 2.8l-.1.1a1.7 1.7 0 0 0-.3 1.8V9a1.7 1.7 0 0 0 1.5 1H21a2 2 0 1 1 0 4h-.1a1.7 1.7 0 0 0-1.5 1z"/>',
  search: '<circle cx="11" cy="11" r="7"/><path d="m20 20-3.5-3.5"/>',
  more: '<circle cx="5" cy="12" r="1.6"/><circle cx="12" cy="12" r="1.6"/><circle cx="19" cy="12" r="1.6"/>',
  lock: '<rect x="5" y="11" width="14" height="10" rx="2"/><path d="M8 11V7a4 4 0 0 1 8 0v4"/>',
  close: '<path d="M6 6l12 12M18 6 6 18"/>',
  prev: '<path d="m15 6-6 6 6 6"/>',
  up: '<path d="m6 15 6-6 6 6"/>',
  next: '<path d="m9 6 6 6-6 6"/>',
  upload: '<path d="M12 16V4M7 9l5-5 5 5M4 20h16"/>',
  folderPlus: '<path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/><path d="M12 11v5M9.5 13.5h5"/>',
};
function icon(name, extra = '') {
  const s = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  s.setAttribute('viewBox', '0 0 24 24');
  s.setAttribute('fill', name === 'more' ? 'currentColor' : 'none');
  s.setAttribute('stroke', 'currentColor');
  s.setAttribute('stroke-width', '1.8');
  s.setAttribute('stroke-linecap', 'round');
  s.setAttribute('stroke-linejoin', 'round');
  s.setAttribute('aria-hidden', 'true');
  if (extra) s.setAttribute('class', extra);
  s.innerHTML = ICONS[name];
  return s;
}
const MARK = '<svg class="brand-mark" viewBox="0 0 32 32" aria-hidden="true"><rect width="32" height="32" rx="8" fill="#0f766e"/><circle cx="16" cy="16" r="7.5" fill="none" stroke="#fff" stroke-width="3"/><circle cx="16" cy="16" r="2.4" fill="#fff"/></svg>';
const brand = () => h('div', { class: 'brand', html: `${MARK}<span>OneSpace</span>` });

// ======================================================================= formatting
function fmtSize(n) {
  if (n == null) return '';
  const u = ['B', 'KB', 'MB', 'GB', 'TB'];
  let i = 0;
  while (n >= 1024 && i < u.length - 1) { n /= 1024; i++; }
  return `${n < 10 && i ? n.toFixed(1) : Math.round(n)} ${u[i]}`;
}
function fmtTime(iso) {
  if (!iso) return '';
  const d = new Date(iso), s = (Date.now() - d) / 1000;
  if (s < 60) return 'just now';
  if (s < 3600) return `${Math.floor(s / 60)} min ago`;
  if (s < 86400 && new Date().getDate() === d.getDate()) return d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  if (s < 172800) return 'yesterday';
  return d.toLocaleDateString([], { day: 'numeric', month: 'short', year: d.getFullYear() === new Date().getFullYear() ? undefined : 'numeric' });
}
const ext = (name) => (name.includes('.') ? name.split('.').pop().toLowerCase() : '');
const CATS = {
  doc: [['doc', 'docx', 'odt', 'rtf', 'txt', 'md', 'pages'], '#2563eb'],
  sheet: [['xls', 'xlsx', 'csv', 'ods', 'numbers'], '#15803d'],
  slide: [['ppt', 'pptx', 'odp', 'key'], '#c2410c'],
  pdf: [['pdf'], '#b91c1c'],
  image: [['jpg', 'jpeg', 'png', 'gif', 'webp', 'svg', 'heic', 'bmp', 'avif'], '#7c3aed'],
  video: [['mp4', 'mov', 'webm', 'mkv', 'avi'], '#db2777'],
  audio: [['mp3', 'wav', 'aac', 'm4a', 'flac', 'ogg'], '#0891b2'],
  archive: [['zip', 'rar', '7z', 'tar', 'gz'], '#78716c'],
  code: [['py', 'js', 'ts', 'json', 'yaml', 'yml', 'sql', 'html', 'css', 'java', 'c', 'cpp', 'rs', 'go', 'sh', 'ps1', 'xml', 'toml', 'ini', 'log'], '#475569'],
};
function category(name) {
  const e = ext(name);
  for (const [k, [list]] of Object.entries(CATS)) if (list.includes(e)) return k;
  return 'other';
}
function fileIcon(node) {
  if (node.kind === 'folder') return h('div', { class: 'ficon', style: 'background:#d9a42b', html: '<svg viewBox="0 0 24 24" width="18" height="18" fill="#fff"><path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/></svg>' });
  const c = CATS[category(node.name)];
  return h('div', { class: 'ficon', style: `background:${c ? c[1] : '#64748b'}` }, (ext(node.name) || 'file').slice(0, 4).toUpperCase());
}
const MIME = {
  pdf: 'application/pdf', png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp',
  svg: 'image/svg+xml', avif: 'image/avif', bmp: 'image/bmp', mp4: 'video/mp4', webm: 'video/webm', mov: 'video/quicktime',
  mp3: 'audio/mpeg', wav: 'audio/wav', aac: 'audio/aac', m4a: 'audio/mp4', ogg: 'audio/ogg', flac: 'audio/flac',
};
const mimeOf = (name) => MIME[ext(name)] || 'application/octet-stream';

// ======================================================================= API
// Pages (folder lists, recent, favourites…) are remembered on this device, so with no connection
// OneSpace still opens and shows what you last saw. Live-only endpoints are never cached.
const cacheable = (method, path, raw) => method === 'GET' && !raw && !/^\/(sync|chunks|search|lan)/.test(path);
const OFFLINE_MSG = 'Cannot reach your OneSpace server. Check your connection.';
async function api(method, path, body, { headers = {}, raw = false } = {}) {
  const hd = { ...headers };
  if (state.token) hd.Authorization = `Bearer ${state.token}`;
  const ctl = new AbortController();
  // A stalled network must not hang the app: give up and fall back to offline mode instead.
  const timer = setTimeout(() => ctl.abort(), path.startsWith('/sync/wait') ? 45000 : path.startsWith('/chunks/') ? 180000 : 25000);
  const opts = { method, headers: hd, signal: ctl.signal };
  if (body instanceof Uint8Array) opts.body = body;
  else if (body !== undefined) { hd['Content-Type'] = 'application/json'; opts.body = JSON.stringify(body); }
  const useCache = cacheable(method, path, raw);
  const offline = async () => {
    setOnline(false);
    if (useCache) { const c = await cacheGet(path); if (c) return c; }
    throw new AppError('OFFLINE', OFFLINE_MSG);
  };
  let r;
  try {
    r = await fetch(API + path, opts);
  } catch {
    return offline();
  } finally { clearTimeout(timer); }
  // OneSpace itself never answers 502–504: those come from a proxy (e.g. Tailscale) whose server is down.
  if ([502, 503, 504].includes(r.status)) return offline();
  setOnline(true);
  if (useCache && r.ok) {
    const data = await r.json();
    cachePut(path, data);
    return data;
  }
  if (!r.ok) {
    let e = {};
    try { e = (await r.json()).error || {}; } catch { /* not json */ }
    if (state.token && (e.code === 'DEVICE_REVOKED' || (e.code === 'AUTHENTICATION_FAILED' && !path.startsWith('/auth/login')))) {
      forgetSession(e.code === 'DEVICE_REVOKED' ? 'This browser was removed from your OneSpace. Sign in again.' : 'Please sign in again.');
    }
    throw new AppError(e.code || `HTTP_${r.status}`, e.message || r.statusText, e);
  }
  return raw ? r : r.json();
}
async function withRetry(fn, tries = 4) {
  for (let i = 0; ; i++) {
    try { return await fn(); } catch (e) {
      // Already known to be offline: fail fast so the change goes to the outbox instead of waiting.
      if (i >= tries - 1 || (!state.online && i >= 1) || !['OFFLINE', 'HTTP_502', 'HTTP_503', 'HTTP_504', 'CONTENT_INTEGRITY_FAILED'].includes(e.code)) throw e;
      await sleep(800 * 2 ** i * (0.5 + Math.random()));
    }
  }
}

// ======================================================================= crypto (WebCrypto)
const b64 = (u8) => { let s = ''; for (const b of u8) s += String.fromCharCode(b); return btoa(s); };
const unb64 = (s) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
const hex = (buf) => Array.from(new Uint8Array(buf), (b) => b.toString(16).padStart(2, '0')).join('');
const B32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
function b32encode(u8) {
  let bits = 0, val = 0, out = '';
  for (const b of u8) {
    val = (val << 8) | b; bits += 8;
    while (bits >= 5) { out += B32[(val >> (bits - 5)) & 31]; bits -= 5; }
    val &= (1 << bits) - 1;
  }
  if (bits > 0) out += B32[(val << (5 - bits)) & 31];
  return out.match(/.{1,4}/g).join('-');
}
function b32decode(s) {
  s = s.toUpperCase().replace(/[^A-Z2-7]/g, '');
  let bits = 0, val = 0; const out = [];
  for (const c of s) {
    val = (val << 5) | B32.indexOf(c); bits += 5;
    if (bits >= 8) { out.push((val >> (bits - 8)) & 255); bits -= 8; }
    val &= (1 << bits) - 1;
  }
  return new Uint8Array(out);
}
const VAULT_AAD = te.encode('onespace-vault-v1');
const hmacKey = (raw) => crypto.subtle.importKey('raw', raw, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
const hmac = async (key, data) => new Uint8Array(await crypto.subtle.sign('HMAC', key, data));
const aesKey = (raw) => crypto.subtle.importKey('raw', raw, 'AES-GCM', false, ['encrypt', 'decrypt']);
// One access code, two halves: PBKDF2 gives 64 bytes. The first 32 wrap the file key and
// never leave this device; the last 32 ("auth") are what the server checks. Same on every device.
async function codeHalves(code, salt, iterations) {
  const base = await crypto.subtle.importKey('raw', te.encode(code), 'PBKDF2', false, ['deriveBits']);
  const dk = new Uint8Array(await crypto.subtle.deriveBits({ name: 'PBKDF2', hash: 'SHA-256', salt, iterations }, base, 512));
  return { wrapKey: dk.slice(0, 32), auth: hex(dk.slice(32)) };
}
const recoveryAuth = async (rk) => hex(await hmac(await hmacKey(rk), te.encode('onespace/recovery-auth')));
async function wrap(raw, mk) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: VAULT_AAD }, await aesKey(raw), mk);
  return { nonce: b64(iv), ct: b64(new Uint8Array(ct)) };
}
async function unwrap(raw, env) {
  return new Uint8Array(await crypto.subtle.decrypt({ name: 'AES-GCM', iv: unb64(env.nonce), additionalData: VAULT_AAD }, await aesKey(raw), unb64(env.ct)));
}
async function createVault(code) {
  const mk = crypto.getRandomValues(new Uint8Array(32));
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const rk = crypto.getRandomValues(new Uint8Array(32));
  const iterations = 600000;
  const { wrapKey, auth } = await codeHalves(code, salt, iterations);
  const vault = {
    version: 2, kdf: { alg: 'PBKDF2-SHA256', iterations, salt: b64(salt) },
    code_envelope: await wrap(wrapKey, mk),
    recovery_envelope: await wrap(rk, mk),
  };
  return { mk, vault, recovery: b32encode(rk), auth: { code_auth: auth, recovery_auth: await recoveryAuth(rk) } };
}
async function newCodeVault(vault, mk, code) {
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const iterations = vault.kdf.iterations;
  const { wrapKey, auth } = await codeHalves(code, salt, iterations);
  return { vault: { ...vault, kdf: { alg: 'PBKDF2-SHA256', iterations, salt: b64(salt) }, code_envelope: await wrap(wrapKey, mk) }, auth };
}

// Remember the file key on this device so a reload does not ask for the code again. It is stored
// encrypted under a non-extractable browser key; signing out erases both.
const idb = () => new Promise((res, rej) => {
  const r = indexedDB.open('onespace', 1);
  r.onupgradeneeded = () => r.result.createObjectStore('kv');
  r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error);
});
async function kv(mode, fn) {
  const db = await idb();
  return new Promise((res, rej) => {
    const tx = db.transaction('kv', mode); const req = fn(tx.objectStore('kv'));
    tx.oncomplete = () => res(req?.result); tx.onerror = () => rej(tx.error);
  });
}
async function rememberKey(mk) {
  try {
    const dev = await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const ct = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, dev, mk);
    await kv('readwrite', (st) => st.put({ dev, iv, ct }, 'session'));
  } catch { /* private mode etc.: the code is asked again after a reload */ }
}
async function recallKey() {
  try {
    const v = await kv('readonly', (st) => st.get('session'));
    return v ? new Uint8Array(await crypto.subtle.decrypt({ name: 'AES-GCM', iv: v.iv }, v.dev, v.ct)) : null;
  } catch { return null; }
}
const forgetKey = () => kv('readwrite', (st) => st.delete('session')).catch(() => {});
async function deriveKeys(mk) {
  const k = await hmacKey(mk);
  return {
    enc: await aesKey(await hmac(k, te.encode('onespace/enc'))),
    mac: await hmacKey(await hmac(k, te.encode('onespace/mac'))),
  };
}
const chunkId = async (data) => hex(await hmac(state.keys.mac, data));
const fileHash = async (ids) => hex(await hmac(state.keys.mac, te.encode('file\n' + ids.join('\n'))));
async function encryptChunk(cid, data) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: te.encode(cid) }, state.keys.enc, data));
  const out = new Uint8Array(12 + ct.length);
  out.set(iv); out.set(ct, 12);
  return out;
}
async function decryptChunk(cid, blob) {
  let pt;
  try {
    pt = new Uint8Array(await crypto.subtle.decrypt({ name: 'AES-GCM', iv: blob.slice(0, 12), additionalData: te.encode(cid) }, state.keys.enc, blob.slice(12)));
  } catch { throw new AppError('CONTENT_INTEGRITY_FAILED', 'A piece of this file failed its integrity check.'); }
  if ((await chunkId(pt)) !== cid) throw new AppError('CONTENT_INTEGRITY_FAILED', 'A piece of this file does not match its fingerprint.');
  return pt;
}

// ======================================================================= content transfer
async function uploadFile(file, parentId, onProgress = () => {}, existing = null) {
  const n = Math.ceil(file.size / CHUNK);
  const slice = async (i) => new Uint8Array(await file.slice(i * CHUNK, (i + 1) * CHUNK).arrayBuffer());
  const ids = [];
  for (let i = 0; i < n; i++) { ids.push(await chunkId(await slice(i))); onProgress(0.25 * (i + 1) / n); }
  const { missing } = await withRetry(() => api('POST', '/chunks/missing', { ids: [...new Set(ids)] }));
  const need = new Set(missing);
  let sent = 0;
  for (let i = 0; i < n; i++) {
    if (!need.has(ids[i])) continue;
    const blob = await encryptChunk(ids[i], await slice(i));
    const sha = hex(await crypto.subtle.digest('SHA-256', blob));
    await withRetry(() => api('PUT', `/chunks/${ids[i]}`, blob, { headers: { 'X-Content-SHA256': sha, 'Content-Type': 'application/octet-stream' } }));
    if (file.size <= 50 * 1024 * 1024) keepChunk(ids[i], blob); // what you upload is also available offline here
    need.delete(ids[i]);
    onProgress(0.25 + 0.75 * (++sent) / missing.length);
  }
  // Same name as an existing file => save as a new version of it (old versions stay in history).
  const body = { idempotency_key: crypto.randomUUID(), parent_id: parentId, name: file.name, manifest: ids, size: file.size,
    file_hash: await fileHash(ids), node_id: existing?.id ?? null, base_rev: existing?.rev_id ?? null };
  const r = await withRetry(() => api('POST', '/files/commit', body));
  onProgress(1);
  return r;
}
async function fetchContent(node, manifest = node.manifest, expectedHash = node.file_hash, onProgress = () => {}) {
  if ((await fileHash(manifest)) !== expectedHash) throw new AppError('CONTENT_INTEGRITY_FAILED', 'File list does not match its fingerprint.');
  const parts = [];
  for (let i = 0; i < manifest.length; i++) {
    parts.push(await decryptChunk(manifest[i], await getChunk(manifest[i])));
    onProgress((i + 1) / manifest.length);
  }
  return new Blob(parts, { type: mimeOf(node.name) });
}
// Pieces of files you open are kept on this device (still encrypted, exactly as the server stores
// them), so those files open offline too. Oldest pieces are dropped beyond CHUNK_CAP.
const CHUNK_CAP = 300 * 1024 * 1024;
async function getChunk(id) {
  const local = await kv('readonly', (st) => st.get(`chunk:${id}`)).catch(() => null);
  if (local) return local;
  try {
    const r = await withRetry(() => api('GET', `/chunks/${id}`, undefined, { raw: true }));
    const buf = new Uint8Array(await r.arrayBuffer());
    keepChunk(id, buf);
    return buf;
  } catch (e) {
    if (isOffline(e)) throw new AppError('OFFLINE', 'You are offline, and this file has not been opened on this device before. Open it once while connected to have it offline.');
    throw e;
  }
}
function keepChunk(id, buf) {
  kv('readwrite', (st) => {
    st.put(buf, `chunk:${id}`);
    const rq = st.get('chunkindex');
    rq.onsuccess = () => {
      const idx = (rq.result || []).filter((x) => x.id !== id);
      idx.push({ id, n: buf.length });
      let total = idx.reduce((a, x) => a + x.n, 0);
      while (total > CHUNK_CAP && idx.length > 1) { const old = idx.shift(); total -= old.n; st.delete(`chunk:${old.id}`); }
      st.put(idx, 'chunkindex');
    };
  }).catch(() => { /* storage full or private mode: just not kept */ });
}
const isIOS = () => /iP(hone|ad|od)/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
// Hand a finished file to the user. On iPhone the share sheet ("Save to Files") is the reliable way;
// sharing needs a fresh tap, so after a long conversion we offer a button instead.
async function deliver(blob, name) {
  if (isIOS() && navigator.canShare) {
    const file = new File([blob], name, { type: blob.type || 'application/octet-stream' });
    if (navigator.canShare({ files: [file] })) {
      const share = () => navigator.share({ files: [file] }).catch((e) => { if (e.name !== 'AbortError') saveBlob(blob, name); });
      try { await navigator.share({ files: [file] }); return; } catch (e) {
        if (e.name === 'AbortError') return;
        toast(`${name} is ready`, { ms: 20000, action: { label: 'Save / Share', run: share } });
        return;
      }
    }
  }
  saveBlob(blob, name);
}
function saveBlob(blob, name) {
  const url = URL.createObjectURL(blob);
  const a = h('a', { href: url, download: name });
  document.body.append(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 30000);
}

// ======================================================================= toasts, menus, modals
function toast(msg, { bad = false, action, ms = action ? 8000 : 4500 } = {}) {
  const t = h('div', { class: `toast${bad ? ' bad' : ''}`, role: bad ? 'alert' : 'status' }, h('span', {}, msg),
    action && h('button', { onclick: () => { action.run(); t.remove(); } }, action.label));
  $('#toasts').append(t);
  // A toast with an action (Undo) waits while a finger or pointer is on it.
  let timer = setTimeout(() => t.remove(), ms);
  const hold = () => clearTimeout(timer), go = () => { clearTimeout(timer); timer = setTimeout(() => t.remove(), 2500); };
  if (action) { t.addEventListener('pointerenter', hold); t.addEventListener('pointerleave', go); t.addEventListener('touchstart', hold, { passive: true }); t.addEventListener('touchend', go); }
}
const fail = (e) => { console.error(e); toast(e.message || String(e), { bad: true }); };

let openMenuEl = null;
function closeMenu() { openMenuEl?.remove(); openMenuEl = null; }
function showMenu(anchor, entries) {
  closeMenu();
  const m = h('div', { class: 'menu', role: 'menu' });
  for (const e of entries) {
    if (e === '-') { m.append(h('hr')); continue; }
    m.append(h('button', { role: 'menuitem', class: e.danger ? 'danger' : '', onclick: () => { closeMenu(); e.run(); } }, e.label));
  }
  document.body.append(m);
  const r = anchor.getBoundingClientRect();
  const top = Math.min(r.bottom + 4, innerHeight - m.offsetHeight - 8);
  m.style.top = `${Math.max(8, top)}px`;
  m.style.left = `${Math.max(8, Math.min(r.right - m.offsetWidth, innerWidth - m.offsetWidth - 8))}px`;
  openMenuEl = m;
  m.querySelector('button')?.focus();
}
document.addEventListener('click', (e) => { if (openMenuEl && !openMenuEl.contains(e.target) && !e.target.closest('[data-menu]')) closeMenu(); });
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') { if (openMenuEl) closeMenu(); else $('#modal-root').lastElementChild?.dispatchEvent(new Event('close')); }
  if (openMenuEl && (e.key === 'ArrowDown' || e.key === 'ArrowUp')) {
    const items = [...openMenuEl.querySelectorAll('button')];
    const i = items.indexOf(document.activeElement);
    items[(i + (e.key === 'ArrowDown' ? 1 : -1) + items.length) % items.length].focus();
    e.preventDefault();
  }
});

function modal(title, body, { footer, wide = false, onClose, beforeClose, cls = '', head } = {}) {
  const prev = document.activeElement;
  const box = h('div', { class: `modal${wide ? ' wide' : ''} ${cls}`, role: 'dialog', 'aria-modal': 'true', 'aria-label': title },
    h('header', {}, h('h3', {}, title), head, h('button', { class: 'btn ghost icon', 'aria-label': 'Close', onclick: () => close() }, icon('close'))),
    h('div', { class: 'body' }, body), footer && h('footer', {}, footer));
  const bd = h('div', { class: 'backdrop', onmousedown: (e) => { if (e.target === bd) close(); } }, box);
  let asking = false;
  async function close(force) {
    if (!bd.isConnected || asking) return;
    // beforeClose can stop the close (e.g. "Discard unsaved changes?").
    if (beforeClose && force !== true) { asking = true; const ok = await beforeClose(); asking = false; if (!ok) return; }
    bd.remove(); onClose?.(); prev?.focus?.();
  }
  bd.addEventListener('close', close);
  $('#modal-root').append(bd);
  (box.querySelector('input') || box.querySelector('footer .btn.primary') || box.querySelector('button'))?.focus();
  return close;
}
function promptDialog(title, label, value = '', okText = 'Save') {
  return new Promise((resolve) => {
    let done = false;
    const input = h('input', { class: 'input', value });
    const ok = () => { done = true; close(); resolve(input.value.trim() || null); };
    input.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); ok(); } });
    const close = modal(title, h('div', { class: 'field' }, h('label', {}, label), input), {
      footer: [h('button', { class: 'btn', onclick: () => close() }, 'Cancel'), h('button', { class: 'btn primary', onclick: ok }, okText)],
      onClose: () => { if (!done) resolve(null); },
    });
    const dot = value.lastIndexOf('.');
    input.setSelectionRange(0, dot > 0 ? dot : value.length);
  });
}
function confirmDialog(title, message, okText = 'OK', danger = false) {
  return new Promise((resolve) => {
    let done = false;
    const close = modal(title, h('p', { style: 'margin:0' }, message), {
      footer: [h('button', { class: 'btn', onclick: () => close() }, 'Cancel'),
        h('button', { class: `btn primary${danger ? ' danger' : ''}`, style: danger ? 'background:var(--danger);border-color:var(--danger);color:#fff' : '', onclick: () => { done = true; close(); resolve(true); } }, okText)],
      onClose: () => { if (!done) resolve(false); },
    });
  });
}

// ======================================================================= auth screens
function authCard(...kids) {
  const app = $('#app');
  app.replaceChildren(h('div', { class: 'auth' }, h('div', { class: 'auth-card' }, brand(), ...kids)));
  [...app.querySelectorAll('input')].find((i) => !i.value)?.focus();
}
function authTabs(on, status) {
  const tab = (id, label, go) => h('button', { type: 'button', class: on === id ? 'on' : '', 'aria-pressed': String(on === id), onclick: on === id ? null : go }, label);
  return h('div', { class: 'auth-tabs', role: 'group', 'aria-label': 'Sign in or create account' },
    tab('in', 'Sign in', () => status.initialized ? screenLogin() : screenNoAccount(status)),
    tab('new', 'Create account', () => screenSetup(status)));
}
// Status of this OneSpace: is there an account yet, and does this device need an invite to add one?
async function setupStatus() { return api('GET', '/setup/status'); }
function screenNoAccount(status) {
  authCard(authTabs('in', status), h('h1', {}, 'No account here yet'),
    h('p', { class: 'lead' }, 'This OneSpace is brand new. Create the first account on this laptop.'),
    h('button', { class: 'btn primary', onclick: () => screenSetup(status) }, 'Create account'));
}
const USERNAME_RE = /^[a-z0-9][a-z0-9._-]{1,30}[a-z0-9]$/;
function usernameField(value = '') {
  const [f, inp] = field('Username', { id: 'username', autocomplete: 'username', autocapitalize: 'none', spellcheck: 'false', value });
  const get = () => inp.value.trim().toLowerCase();
  return { f, inp, get };
}
function field(label, attrs) {
  const input = h('input', { class: 'input', ...attrs });
  return [h('div', { class: 'field' }, h('label', { for: attrs.id }, label), input), input];
}
function busy(btn, text) { const old = btn.textContent; btn.disabled = true; btn.textContent = text; return () => { btn.disabled = false; btn.textContent = old; }; }
const deviceLabel = () => {
  const ua = navigator.userAgent;
  const b = /Edg\//.test(ua) ? 'Edge' : /Chrome\//.test(ua) ? 'Chrome' : /Firefox\//.test(ua) ? 'Firefox' : /Safari\//.test(ua) ? 'Safari' : 'Browser';
  const os = /Android/.test(ua) ? 'Android' : /iPhone|iPad/.test(ua) ? 'iOS' : /Windows/.test(ua) ? 'Windows' : /Mac/.test(ua) ? 'macOS' : 'Linux';
  return `${b} on ${os}`;
};

function screenInsecure() {
  authCard(h('h1', {}, 'A secure connection is required'),
    h('p', { class: 'lead' }, 'Your browser only allows encryption on secure pages. Open OneSpace on this computer at http://localhost:8750, or from other devices through an https:// address (for example with "tailscale serve").'));
}

function codeFields(label) {
  const [f1, c1] = field(label, { id: 'code', type: 'password', autocomplete: 'new-password', minlength: 6 });
  const [f2, c2] = field('Type it again', { id: 'code2', type: 'password', autocomplete: 'new-password' });
  const check = () => {
    if (c1.value.length < 6) { toast('Use at least 6 characters.', { bad: true }); return null; }
    if (c1.value !== c2.value) { toast('The two codes do not match.', { bad: true }); return null; }
    return c1.value;
  };
  return { fields: [f1, f2], check };
}

function screenSetup(status = { initialized: false, invite_needed: false }) {
  const user = usernameField();
  const { fields, check } = codeFields('Choose an access code');
  const [fInvite, invite] = field('Invite code', { id: 'invite', autocomplete: 'off', autocapitalize: 'characters', spellcheck: 'false', placeholder: 'XXXX-XXXX' });
  const btn = h('button', { class: 'btn primary', type: 'submit' }, 'Create account');
  const form = h('form', {}, user.f,
    h('p', { class: 'hint', style: 'margin-top:-6px' }, '3 or more letters or numbers. You type it when you sign in.'),
    status.invite_needed ? fInvite : '', status.invite_needed ? h('p', { class: 'hint', style: 'margin-top:-6px' }, 'Ask someone who already has an account here: Settings → Invite someone. Or create the account on the OneSpace laptop itself.') : '',
    ...fields, h('p', { class: 'hint' }, 'You will use this same code on your laptop, phone and every other device. It also encrypts your files, so a longer one is safer.'), btn);
  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    const username = user.get();
    if (!USERNAME_RE.test(username)) { toast('Usernames are 3–32 letters or numbers (dots, dashes and underscores allowed inside).', { bad: true }); return user.inp.focus(); }
    if (status.invite_needed && !invite.value.trim()) { toast('Enter the invite code.', { bad: true }); return invite.focus(); }
    const code = check(); if (!code) return;
    const done = busy(btn, 'Creating encryption keys…');
    try {
      const { mk, vault, recovery, auth } = await createVault(code);
      const r = await api('POST', '/setup', { ...auth, vault, username, invite: status.invite_needed ? invite.value.trim() : null, device_name: deviceLabel(), platform: 'web' });
      localStorage.setItem('onespace.user', r.username || username);
      await signedIn(r.token, mk);
      screenRecovery(recovery);
    } catch (err) {
      done();
      if (err.code === 'USERNAME_TAKEN') { toast(err.message, { bad: true }); user.inp.select(); }
      else if (err.code === 'INVITE_REQUIRED') { toast(err.message, { bad: true }); invite.select(); }
      else fail(err);
    }
  });
  authCard(authTabs('new', status), h('h1', {}, 'Create your account'),
    h('p', { class: 'lead' }, status.initialized ? 'Your own private space on this OneSpace. Nobody else here can see your files.' : 'One code opens your files on every device.'), form);
}

function screenRecovery(key) {
  const check = h('input', { type: 'checkbox', id: 'saved' });
  const btn = h('button', { class: 'btn primary', disabled: true, onclick: () => startApp() }, 'Continue to my files');
  check.addEventListener('change', () => { btn.disabled = !check.checked; });
  authCard(h('h1', {}, 'Save your recovery key'),
    h('p', { class: 'lead' }, 'If you ever forget your access code, this key is the only way back in. Nobody, including the server, can reset it.'),
    h('div', { class: 'recovery' }, key),
    h('div', { style: 'display:flex;gap:8px;margin:12px 0 18px' },
      h('button', { class: 'btn', onclick: () => { navigator.clipboard?.writeText(key); toast('Copied.'); } }, 'Copy'),
      h('button', { class: 'btn', onclick: () => saveBlob(new Blob([`OneSpace recovery key\n\n${key}\n\nKeep this offline and private.\n`], { type: 'text/plain' }), 'OneSpace-recovery-key.txt') }, 'Download')),
    h('label', { style: 'display:flex;gap:10px;align-items:center;margin-bottom:18px' }, check, 'I stored it somewhere safe'), btn);
}

function screenLogin(note, useRecovery = false) {
  const user = usernameField(localStorage.getItem('onespace.user') || '');
  const [f1, inp] = useRecovery
    ? field('Recovery key', { id: 'rk', autocomplete: 'off', spellcheck: 'false' })
    : field('Access code', { id: 'code', type: 'password', autocomplete: 'current-password' });
  const btn = h('button', { class: 'btn primary', type: 'submit' }, 'Sign in');
  const form = h('form', {}, user.f, f1, btn);
  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    const username = user.get();
    if (!username) return user.inp.focus();
    if (!inp.value.trim()) return inp.focus();
    const done = busy(btn, 'Signing in…');
    try {
      let body, secret;
      if (useRecovery) {
        const rk = b32decode(inp.value);
        if (rk.length !== 32) throw new AppError('BAD_SECRET', 'That recovery key is not complete.');
        body = { recovery_auth: await recoveryAuth(rk) }; secret = rk;
      } else {
        const p = await api('GET', `/auth/params?username=${encodeURIComponent(username)}`);
        const halves = await codeHalves(inp.value, unb64(p.salt), p.iterations);
        body = { code_auth: halves.auth }; secret = halves.wrapKey;
      }
      const r = await api('POST', '/auth/login', { ...body, username, device_name: deviceLabel(), platform: 'web' });
      localStorage.setItem('onespace.user', r.username || username);
      let mk;
      try { mk = await unwrap(secret, useRecovery ? r.vault.recovery_envelope : r.vault.code_envelope); } catch {
        state.token = r.token; await api('POST', '/auth/logout').catch(() => {}); state.token = null;
        throw new AppError('BAD_SECRET', 'Could not open your files with that code.');
      }
      await signedIn(r.token, mk);
      if (useRecovery) screenNewCode(); else startApp();
    } catch (err) {
      done(); inp.select();
      if (err.code === 'AUTHENTICATION_FAILED') toast(useRecovery ? 'That username or recovery key is not correct.' : 'That username or code is not correct.', { bad: true });
      else fail(err);
    }
  });
  authCard(useRecovery ? '' : authTabs('in', { initialized: true, invite_needed: !['localhost', '127.0.0.1', '[::1]'].includes(location.hostname) }), h('h1', {}, useRecovery ? 'Use your recovery key' : 'Sign in'),
    note ? h('div', { class: 'callout' }, note) : h('p', { class: 'lead' }, useRecovery ? 'Then you can choose a new access code.' : 'The same username and code you use on your other devices.'), form,
    h('button', { class: 'linkish', onclick: () => screenLogin(null, !useRecovery) }, useRecovery ? 'I remember my code' : 'Forgot code?'));
}

function screenNewCode() {
  const { fields, check } = codeFields('New access code');
  const btn = h('button', { class: 'btn primary', type: 'submit' }, 'Save new code');
  const form = h('form', {}, ...fields, btn);
  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    const code = check(); if (!code) return;
    const done = busy(btn, 'Saving…');
    try { await changeCode(code); toast('New code saved. Use it on all your devices.'); startApp(); } catch (err) { done(); fail(err); }
  });
  authCard(h('h1', {}, 'Choose a new code'), h('p', { class: 'lead' }, 'Your recovery key still works. Your files stay as they are.'), form,
    h('button', { class: 'linkish', onclick: () => startApp() }, 'Skip for now'));
}
async function changeCode(code) {
  const { vault, auth } = await newCodeVault(await api('GET', '/vault'), state.mk, code);
  await api('PUT', '/auth/code', { code_auth: auth, vault });
}

async function signedIn(token, mk) {
  state.token = token; localStorage.setItem('onespace.token', token);
  await useMasterKey(mk);
  await rememberKey(mk);
}
async function useMasterKey(mk) { state.mk = mk; state.keys = await deriveKeys(mk); }
function forgetSession(note) {
  state.token = null; state.mk = null; state.keys = null;
  blobCache.clear();
  $('#modal-root')?.replaceChildren();
  localStorage.removeItem('onespace.token');
  forgetKey();
  screenLogin(note);
}
async function signOut(ask = true) {
  const drafts = ask && state.keys ? (await listDrafts()).filter((d) => !d.auto) : [];
  const waiting = drafts.length + (ask ? state.ops.length : 0);
  if (waiting && !(await confirmDialog('Sign out with changes not synced?', `${waiting} change${waiting === 1 ? '' : 's'} made offline ${waiting === 1 ? 'is' : 'are'} saved only on this device. Signing out deletes them. Connect to your server first so they sync.`, 'Delete changes & sign out', true))) return;
  for (const d of await listDrafts()) await dropDraft(d.id);
  state.ops = [];
  await kv('readwrite', (st) => st.clear()).catch(() => {}); // outbox, saved pages and offline file copies
  try { await api('POST', '/auth/logout'); } catch { /* already gone */ }
  forgetSession();
}

// ======================================================================= app shell
const NAV = [
  ['files', 'My Files'], ['recent', 'Recent'], ['favorites', 'Favourites'], ['conflicts', 'Conflicts'],
  ['trash', 'Trash'], ['devices', 'Devices'], ['activity', 'Activity'], ['storage', 'Storage'], ['settings', 'Settings'],
];
function parseRoute() {
  const [name, id] = location.hash.replace(/^#\/?/, '').split('/');
  if (name === 'search') return { name, q: decodeURIComponent(id || '') };
  return { name: NAV.some(([n]) => n === name) ? name : 'files', id: id || 'root' };
}
function go(hash) { if (location.hash !== hash) location.hash = hash; else render(); }

function setOnline(v) {
  if (state.online === v) return;
  state.online = v;
  updateConn();
  if (v) setTimeout(syncAll, 500);
}
function updateConn() {
  const c = $('#conn');
  if (!c) return;
  const n = state.ops.length, s = n === 1 ? '' : 's';
  c.classList.toggle('offline', !state.online);
  c.replaceChildren(h('span', { class: `dot${state.online ? '' : ' off'}` }),
    state.online ? (n ? `Syncing ${n} change${s}…` : 'Connected') : (n ? `Offline – ${n} change${s} will sync` : 'Offline – showing saved copy'));
}

async function startApp() {
  try { state.me = await api('GET', '/auth/me'); } catch (e) { return fail(e); }
  const side = h('nav', { class: 'side', 'aria-label': 'Main' }, brand(),
    NAV.map(([n, label]) => h('button', { class: 'nav', 'data-nav': n, title: label, onclick: () => go(`#/${n}`) }, icon(n), h('span', { class: 'label' }, label), n === 'conflicts' ? h('span', { class: 'count', id: 'conflict-count', hidden: true }) : null)),
    h('div', { class: 'grow' }),
    h('div', { class: 'conn', id: 'conn' }, h('span', { class: 'dot' }), 'Connected'),
    h('button', { class: 'nav', title: 'Sign out', onclick: signOut }, icon('lock'), h('span', { class: 'label' }, 'Sign out')));
  const main = h('main', { id: 'main' });
  $('#app').replaceChildren(h('div', { class: 'shell' }, side, main), h('div', { class: 'drop', id: 'drop' }, 'Drop files to upload'));
  window.onhashchange = render;
  await loadOutbox();
  updateConn();
  render();
  watchChanges();
  syncAll();
}

async function refreshConflictCount() {
  try {
    const n = (await api('GET', '/conflicts')).items.length;
    const el = $('#conflict-count');
    if (el) { el.hidden = !n; el.textContent = n; }
  } catch { /* ignore */ }
}

async function watchChanges() {
  if (state.watching) return;
  state.watching = true;
  try {
    state.cursor = (await api('GET', '/sync/wait?cursor=0&timeout=0')).cursor;
  } catch { /* offline */ }
  let pending = null;
  while (state.keys) {
    try {
      const r = await api('GET', `/sync/wait?cursor=${state.cursor}&timeout=25`);
      if (r.changed) {
        state.cursor = r.cursor;
        clearTimeout(pending);
        pending = setTimeout(() => { if (state.keys && !document.querySelector('.backdrop')) render({ quiet: true }); }, 400);
      }
    } catch { await sleep(5000); }
  }
  state.watching = false;
}

async function render({ quiet = false } = {}) {
  if (!state.keys) return;
  state.route = parseRoute();
  document.querySelectorAll('[data-nav]').forEach((b) => {
    const on = b.dataset.nav === state.route.name;
    b.classList.toggle('active', on);
    b.toggleAttribute('aria-current', on);
  });
  const main = $('#main');
  const views = { files: viewFiles, recent: viewList, favorites: viewList, conflicts: viewList, trash: viewList, search: viewList, devices: viewDevices, activity: viewActivity, storage: viewStorage, settings: viewSettings };
  try {
    const content = await views[state.route.name](state.route);
    const y = scrollY;
    main.replaceChildren(...[content].flat());
    if (quiet) scrollTo(0, y); else scrollTo({ top: 0, behavior: 'instant' });
    reveal(main, quiet);
  } catch (e) {
    if (state.route.name === 'files' && e.code === 'FILE_NOT_FOUND') return go('#/files');
    const off = isOffline(e);
    main.replaceChildren(h('div', { class: 'empty' }, h('strong', {}, off ? 'Not available offline yet' : 'Could not load this page'),
      off ? (state.route.name === 'search' ? 'Search needs a connection to your OneSpace server.' : 'You are offline and this page has not been opened on this device before. It loads by itself when you reconnect.') : e.message, h('div', { style: 'margin-top:14px' }, h('button', { class: 'btn', onclick: () => render() }, 'Try again'))));
  }
  refreshConflictCount();
}

// ======================================================================= scroll effects
// Rows and cards ease in as they scroll into view; the top bar lifts once the page scrolls.
const calm = matchMedia('(prefers-reduced-motion: reduce)');
let revealer;
function reveal(root, instant) {
  revealer?.disconnect();
  const els = root.querySelectorAll('.row.item, .card, .crumbs, h2.title, .sub, .empty');
  if (instant || calm.matches || !('IntersectionObserver' in window)) return;
  let batch = 0;
  revealer = new IntersectionObserver((entries) => {
    for (const en of entries) {
      if (!en.isIntersecting) continue;
      en.target.style.animationDelay = `${Math.min(batch++, 12) * 22}ms`;
      en.target.classList.add('in');
      revealer.unobserve(en.target);
    }
    requestAnimationFrame(() => { batch = 0; });
  }, { rootMargin: '0px 0px -24px 0px' });
  els.forEach((el) => { el.classList.add('reveal'); revealer.observe(el); });
}
const toTop = h('button', { class: 'to-top', 'aria-label': 'Back to top', onclick: () => scrollTo({ top: 0, behavior: calm.matches ? 'auto' : 'smooth' }) }, icon('up'));
document.body.append(toTop);
let ticking = false;
addEventListener('scroll', () => {
  if (ticking) return;
  ticking = true;
  requestAnimationFrame(() => {
    ticking = false;
    document.body.classList.toggle('scrolled', scrollY > 4);
    toTop.classList.toggle('show', scrollY > 500 && !!state.keys);
  });
}, { passive: true });

// ======================================================================= toolbar & list
let searchFocus = false;
function fmtFull(t) { return t ? new Date(t).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' }) : ''; }
function searchBox(initial = '') {
  const input = h('input', { class: 'input', type: 'search', placeholder: 'Search all files', value: initial, 'aria-label': 'Search' });
  let timer;
  const run = () => {
    clearTimeout(timer);
    const q = input.value.trim();
    const target = q ? `#/search/${encodeURIComponent(q)}` : '#/files';
    if (location.hash === target) return;
    searchFocus = true;
    // Typing refines one search: replace the history entry instead of stacking one per letter.
    if (location.hash.startsWith('#/search/') && q) location.replace(target); else go(target);
  };
  input.addEventListener('input', () => { clearTimeout(timer); timer = setTimeout(run, 300); });
  input.addEventListener('keydown', (e) => { if (e.key === 'Enter') run(); });
  if (searchFocus) {
    searchFocus = false;
    requestAnimationFrame(() => { input.focus(); input.setSelectionRange(input.value.length, input.value.length); });
  }
  return h('div', { class: 'search' }, icon('search'), input);
}
// Phones can't pick whole folders (iOS ignores it, Android is unreliable), so they get files only.
const canPickFolders = () => !isIOS() && !/Android/i.test(navigator.userAgent);
// A <label> wrapping the input opens the picker on every browser, iPhone Safari included.
function uploadButton(folderId, { folder = false, primary = true, text } = {}) {
  const input = h('input', { type: 'file', multiple: true, class: 'sr', onchange: (e) => {
    const list = [...e.target.files].map((f) => ({ file: f, path: folder ? f.webkitRelativePath.split('/').slice(0, -1).join('/') : '' }));
    e.target.value = '';
    if (list.length) startUploads(list, folderId);
  } });
  if (folder) input.webkitdirectory = true;
  const label = text || (folder ? 'Upload folder' : 'Upload files');
  input.setAttribute('aria-label', label);
  return h('label', { class: `btn${primary ? ' primary' : ''} upload-btn` }, icon(folder ? 'folderPlus' : 'upload'), label, input);
}
function toolbar(folderId) {
  return h('div', { class: 'topbar' }, searchBox(), h('div', { class: 'spacer' }),
    folderId && [h('button', { class: 'btn', onclick: () => newFolder(folderId) }, icon('folderPlus'), 'New folder'),
      canPickFolders() ? uploadButton(folderId, { folder: true, primary: false }) : null,
      uploadButton(folderId)]);
}
let shownItems = [];
function table(items, kind) {
  shownItems = items;
  if (!items.length) return null;
  const list = h('div', { class: 'list', role: 'table' },
    h('div', { class: 'row head', role: 'row' }, h('span'), h('span', {}, 'Name'), h('span', { class: 'size' }, 'Size'), h('span', { class: 'date' }, kind === 'trash' ? 'Deleted' : 'Modified'), h('span')));
  for (const n of items) list.append(row(n, kind));
  return list;
}
function row(n, kind) {
  const more = h('button', { class: 'btn ghost icon', 'aria-label': `Actions for ${n.name}`, 'data-menu': true }, icon('more'));
  more.addEventListener('click', () => showMenu(more, actionsFor(n, kind)));
  const open = h('button', { class: 'open', title: n.name, onclick: () => (kind === 'trash' ? restore(n) : openNode(n)) }, n.name);
  const r = h('div', { class: 'row item', role: 'row' }, fileIcon(n),
    h('div', { class: 'name' }, open, n.favorite ? h('span', { class: 'star', title: 'Favourite' }, '★') : null, n.conflict_of ? h('span', { class: 'badge' }, 'Conflict copy') : null, n.pending ? h('span', { class: 'badge pending', title: 'Made offline. It syncs as soon as you are connected.' }, 'Waiting to sync') : null,
      h('span', { class: 'meta mobile-meta' }, `${n.kind === 'file' ? fmtSize(n.size) + ' · ' : ''}${fmtTime(kind === 'trash' ? n.deleted_at : n.updated_at)}`),
      kind === 'conflicts' && n.conflict_of ? h('span', { class: 'inline-actions' },
        h('button', { class: 'btn small', onclick: () => resolve(n, 'keep_both') }, 'Keep both'),
        h('button', { class: 'btn small danger-text', onclick: () => resolve(n, 'discard_copy') }, 'Discard copy')) : null),
    h('span', { class: 'meta size' }, n.kind === 'file' ? fmtSize(n.size) : '—'),
    h('span', { class: 'meta date', title: fmtFull(kind === 'trash' ? n.deleted_at : n.updated_at) }, fmtTime(kind === 'trash' ? n.deleted_at : n.updated_at)),
    more);
  r.addEventListener('contextmenu', (e) => { e.preventDefault(); showMenu(more, actionsFor(n, kind)); });
  return r;
}
function actionsFor(n, kind) {
  if (kind === 'trash') return [{ label: 'Restore', run: () => restore(n) }];
  if (isTmp(n.id)) {
    return n.kind === 'folder'
      ? [{ label: 'Open', run: () => openNode(n) }, { label: 'Rename', run: () => rename(n) }, { label: 'Move to…', run: () => move(n) }, '-', { label: 'Cancel (not synced yet)', run: () => remove(n), danger: true }]
      : [{ label: 'Rename', run: () => rename(n) }, { label: 'Move to…', run: () => move(n) }, '-', { label: 'Cancel upload', run: () => remove(n), danger: true }];
  }
  const a = [{ label: n.kind === 'folder' ? 'Open' : SHEETS.includes(ext(n.name)) ? 'Open & edit' : 'Preview', run: () => openNode(n) }];
  if (n.kind === 'file') a.push({ label: 'Download', run: () => download(n) }, { label: 'Export as…', run: () => exportMenu(document.querySelector(`[aria-label="Actions for ${CSS.escape(n.name)}"]`) || $('#main'), n) });
  if (n.conflict_of) a.push('-', { label: 'Keep both versions', run: () => resolve(n, 'keep_both') }, { label: 'Discard this copy', run: () => resolve(n, 'discard_copy'), danger: true });
  a.push('-', { label: 'Rename', run: () => rename(n) }, { label: 'Move to…', run: () => move(n) },
    { label: n.favorite ? 'Remove from favourites' : 'Add to favourites', run: () => toggleFav(n) });
  if (n.kind === 'file') a.push({ label: 'Version history', run: () => versions(n) });
  if (kind !== 'files') a.push({ label: 'Show in folder', run: () => go(`#/files/${n.parent_id}`) });
  a.push('-', { label: 'Move to trash', run: () => remove(n), danger: true });
  return a;
}

async function viewFiles({ id }) {
  const [path, raw] = await Promise.all([folderPath(id), folderItems(id)]);
  const items = withPending(raw, id);
  const crumbs = h('div', { class: 'crumbs' });
  path.forEach((p, i) => {
    if (i) crumbs.append(h('span', { class: 'sep' }, '/'));
    crumbs.append(i === path.length - 1 ? h('span', { style: 'padding:2px 6px' }, p.name) : h('button', { onclick: () => go(`#/files/${p.id}`) }, p.name));
  });
  enableDrop(id);
  return [toolbar(id), crumbs, table(items, 'files') || h('div', { class: 'list' }, h('div', { class: 'empty' },
    h('strong', {}, id === 'root' ? 'Your OneSpace is empty' : 'This folder is empty'),
    canPickFolders() ? 'Drop files here, or upload them from your computer.' : 'Add files from your phone to this folder.',
    h('div', { style: 'margin-top:14px' }, uploadButton(id, { text: 'Upload files here' }))))];
}
const LIST_VIEWS = {
  recent: ['Recent', 'Files changed most recently, on any device.', '/recent', 'Nothing here yet.'],
  favorites: ['Favourites', 'Files and folders you starred.', '/favorites', 'Use “Add to favourites” on any file or folder.'],
  conflicts: ['Conflicts', 'When a file was changed on two devices at once, both versions were kept. Open them, keep what you need, then resolve.', '/conflicts', 'No conflicts. Everything is in sync.'],
  trash: ['Trash', 'Deleted items stay here for 30 days. Restoring brings them back on every device.', '/trash', 'Trash is empty.'],
};
async function viewList({ name, q }) {
  enableDrop(null);
  if (name === 'search') {
    const { items } = await api('GET', `/search?q=${encodeURIComponent(q)}`);
    return [h('div', { class: 'topbar' }, searchBox(q)), h('h2', { class: 'title' }, `Results for “${q}”`), h('p', { class: 'sub' }, `${items.length} item${items.length === 1 ? '' : 's'}`),
      table(items, 'search') || h('div', { class: 'list' }, h('div', { class: 'empty' }, h('strong', {}, 'No matches'), 'Try another part of the name.'))];
  }
  const [title, sub, path, empty] = LIST_VIEWS[name];
  let { items } = await api('GET', path);
  if (name !== 'trash') items = withPending(items, null);
  return [h('div', { class: 'topbar' }, searchBox()), h('h2', { class: 'title' }, title), h('p', { class: 'sub' }, sub),
    table(items, name) || h('div', { class: 'list' }, h('div', { class: 'empty' }, h('strong', {}, empty)))];
}

// ======================================================================= actions
async function openNode(n) {
  if (n.kind === 'folder') return go(`#/files/${n.id}`);
  if (isTmp(n.id)) return toast('This file was added offline. It uploads as soon as you are connected.');
  if (SHEETS.includes(ext(n.name))) return openSheet(n);
  preview(n);
}
const SHEETS = ['xlsx', 'xlsm', 'csv', 'tsv'];
async function preview(n, manifest, fileHashValue, label) {
  // Images in the same list can be browsed with arrows, the keyboard or a swipe.
  const gallery = !manifest && category(n.name) === 'image' ? shownItems.filter((x) => x.kind === 'file' && !isTmp(x.id) && category(x.name) === 'image') : [];
  let idx = Math.max(0, gallery.findIndex((x) => x.id === n.id));
  const urls = new Map();
  const area = h('div', { class: 'preview' });
  const meta = h('span', { class: 'meta', style: 'margin-right:auto' });
  const dl = h('button', { class: 'btn primary' }, 'Download');
  const exp = h('button', { class: 'btn', 'data-menu': true }, 'Export ▾');
  const close = modal(label || n.name, area, {
    wide: true,
    footer: [meta, exp, dl],
    onClose: () => { document.removeEventListener('keydown', onKey); urls.forEach((u) => u.then((x) => URL.revokeObjectURL(x)).catch(() => {})); },
  });
  const title = area.closest('.modal').querySelector('header h3');
  const many = gallery.length > 1;
  const arrow = (dir) => h('button', { class: `nav-arrow ${dir}`, 'aria-label': dir === 'prev' ? 'Previous image' : 'Next image', onclick: () => step(dir === 'prev' ? -1 : 1) }, icon(dir));
  const step = (d) => { if (!many) return; idx = (idx + d + gallery.length) % gallery.length; show(gallery[idx], d); };
  function onKey(e) {
    if (e.target.closest?.('input,textarea')) return;
    if (e.key === 'ArrowLeft') step(-1);
    if (e.key === 'ArrowRight') step(1);
  }
  if (many) {
    document.addEventListener('keydown', onKey);
    let x0 = null;
    area.addEventListener('touchstart', (e) => { x0 = e.touches[0].clientX; }, { passive: true });
    area.addEventListener('touchend', (e) => { if (x0 === null) return; const dx = e.changedTouches[0].clientX - x0; x0 = null; if (Math.abs(dx) > 50) step(dx < 0 ? 1 : -1); });
  }
  async function imageUrl(m) {
    if (!urls.has(m.id)) urls.set(m.id, fetchContent(m).then((b) => URL.createObjectURL(b)));
    try { return await urls.get(m.id); } catch (e) { urls.delete(m.id); throw e; }
  }
  async function show(m, dir = 0) {
    title.textContent = label || m.name;
    meta.textContent = `${many ? `${idx + 1} of ${gallery.length} · ` : ''}${fmtSize(m.size)} · encrypted end-to-end`;
    dl.onclick = () => download(m, manifest, fileHashValue);
    exp.onclick = () => exportMenu(exp, m, { manifest, fh: fileHashValue });
    const cat = category(m.name);
    const e = ext(m.name);
    if (SHEETS.includes(e)) {
      area.replaceChildren(h('div', { class: 'empty' }, h('strong', {}, 'Spreadsheet'), h('button', { class: 'btn primary', style: 'margin-top:12px', onclick: () => { close(); openSheet(m, { manifest, fh: fileHashValue, readOnly: !!manifest, label }); } }, manifest ? 'Open this version' : 'Open in editor')));
      return;
    }
    if (e === 'docx' || e === 'pptx') {
      const status = h('div', { class: 'meta' }, 'Decrypting…');
      area.replaceChildren(status);
      try {
        const [C, blob] = await Promise.all([conv(), getBlob(m, manifest, fileHashValue, (p) => { status.textContent = `Decrypting… ${Math.round(p * 100)}%`; })]);
        const u8 = new Uint8Array(await blob.arrayBuffer());
        const doc = h('div', { class: 'docview' });
        if (e === 'docx') {
          for (const b of await C.readDocx(u8)) {
            if (b.table) doc.append(h('table', {}, b.table.map((r) => h('tr', {}, r.map((c) => h('td', {}, c))))));
            else if (b.p.trim()) doc.append(h('p', {}, b.p));
          }
        } else {
          (await C.readPptx(u8)).forEach((lines, i) => doc.append(h('section', {}, h('div', { class: 'meta' }, `Slide ${i + 1}`), lines.map((l, j) => h(j ? 'p' : 'h4', {}, l)))));
        }
        area.replaceChildren(doc.childElementCount ? doc : h('div', { class: 'empty' }, h('strong', {}, 'No text in this file')));
      } catch (err) { area.replaceChildren(h('div', { class: 'empty' }, h('strong', {}, 'Could not read this file'), err.message)); }
      return;
    }
    const previewable = ['image', 'video', 'audio', 'pdf', 'code'].includes(cat) || ['txt', 'md'].includes(e);
    if (!previewable || m.size > 200 * 1024 * 1024) {
      area.replaceChildren(h('div', { class: 'empty' }, h('strong', {}, 'No preview for this file type'), 'Download it to open it in the app you normally use.'));
      return;
    }
    const status = h('div', { class: 'meta' }, 'Decrypting…');
    if (cat === 'image') {
      const want = m.id;
      if (!urls.has(m.id)) area.replaceChildren(status, ...(many ? [arrow('prev'), arrow('next')] : []));
      let src;
      try { src = await imageUrl(m); } catch (err) { if (gallery[idx]?.id === want || !many) { close(); fail(err); } return; }
      if (many && gallery[idx].id !== want) return; // the user already moved on
      const img = h('img', { src, alt: m.name, class: dir ? `slide-${dir > 0 ? 'next' : 'prev'}` : 'fade' });
      area.replaceChildren(img, ...(many ? [arrow('prev'), arrow('next')] : []));
      if (many) [1, -1].forEach((d) => imageUrl(gallery[(idx + d + gallery.length) % gallery.length]).catch(() => {})); // warm the neighbours
      return;
    }
    area.replaceChildren(status);
    let url;
    try {
      const blob = await getBlob(m, manifest, fileHashValue, (p) => { status.textContent = `Decrypting… ${Math.round(p * 100)}%`; });
      if (cat === 'code' || ['txt', 'md'].includes(e)) {
        const text = td.decode(await blob.slice(0, 2 * 1024 * 1024).arrayBuffer());
        area.replaceChildren(h('pre', {}, text + (blob.size > 2 * 1024 * 1024 ? '\n\n… (preview truncated)' : '')));
        return;
      }
      url = URL.createObjectURL(blob);
      urls.set(`x${m.id}`, Promise.resolve(url));
      area.replaceChildren(cat === 'video' ? h('video', { src: url, controls: true })
        : cat === 'audio' ? h('audio', { src: url, controls: true })
        : h('iframe', { src: url, title: m.name }));
    } catch (err) { close(); fail(err); }
  }
  show(many ? gallery[idx] : n);
}
async function download(n, manifest, fh) {
  const t = h('div', { class: 'toast' }, `Downloading ${n.name}…`);
  $('#toasts').append(t);
  try {
    const blob = await getBlob(n, manifest, fh, (p) => { t.textContent = `Downloading ${n.name}… ${Math.round(p * 100)}%`; });
    t.remove();
    await deliver(blob, n.name);
  } catch (e) { fail(e); } finally { t.remove(); }
}
async function newFolder(parentId) {
  const name = await promptDialog('New folder', 'Folder name', '', 'Create');
  if (!name) return;
  try {
    const r = await createFolder(parentId, name);
    if (r.existed) toast(`“${r.name}” already exists here.`);
    render();
  } catch (e) { fail(e); }
}
async function rename(n) {
  const name = await promptDialog(`Rename ${n.kind}`, 'New name', n.name, 'Rename');
  if (!name || name === n.name) return;
  try { const r = await change(n, { name }); if (r.name !== name) toast(`That name was taken, so it is now “${r.name}”.`); render(); } catch (e) { fail(e); }
}
async function toggleFav(n) {
  if (isTmp(n.id)) return toast('You can star it once it has synced.');
  try { await change(n, { favorite: !n.favorite }); render(); } catch (e) { fail(e); }
}
async function remove(n) {
  if (isTmp(n.id)) { await cancelPending(n.id); toast(`Cancelled “${n.name}”. It was never uploaded.`); return render(); }
  try {
    if (await trashNode(n)) toast(`“${n.name}” goes to trash when you are back online.`);
    else toast(`Moved “${n.name}” to trash.`, { action: { label: 'Undo', run: () => restore(n) } });
    render();
  } catch (e) { fail(e); if (e.code === 'REVISION_CONFLICT') render(); }
}
async function restore(n) {
  try { const r = await api('POST', `/nodes/${n.id}/restore`); toast(`Restored “${r.name}”.`); render(); } catch (e) { fail(e); }
}
async function resolve(n, action) {
  try {
    await api('POST', `/conflicts/${n.id}/resolve`, { action });
    toast(action === 'keep_both' ? 'Both versions kept.' : 'Conflict copy moved to trash.');
    render();
  } catch (e) { fail(e); }
}
function move(n) {
  let cur = 'root';
  const list = h('div', { class: 'picker' });
  const where = h('div', { class: 'meta', style: 'margin-bottom:10px' });
  let close;
  const confirm = h('button', { class: 'btn primary' }, 'Move here');
  async function load(id) {
    cur = id;
    try {
      const [path, raw] = await Promise.all([folderPath(id), folderItems(id)]);
      const items = withPending(raw, id);
      where.textContent = path.map((p) => p.name).join(' / ');
      list.replaceChildren(
        ...(path.length > 1 ? [h('button', { onclick: () => load(path[path.length - 2].id) }, '↑  Up one level')] : []),
        ...items.filter((x) => x.kind === 'folder' && x.id !== n.id).map((x) => h('button', { onclick: () => load(x.id) }, fileIcon(x), x.name)));
      if (list.childElementCount === 0) list.append(h('div', { class: 'meta', style: 'padding:12px' }, 'No subfolders'));
      confirm.disabled = id === n.parent_id;
    } catch (e) { fail(e); }
  }
  confirm.addEventListener('click', async () => {
    try { const r = await change(n, { parent_id: cur }); close(); toast(r.queued ? `“${n.name}” moves when you are back online.` : `Moved “${n.name}”.`); render(); } catch (e) { fail(e); }
  });
  close = modal(`Move “${n.name}”`, [where, list], { footer: [h('button', { class: 'btn', onclick: () => close() }, 'Cancel'), confirm] });
  load('root');
}
async function versions(n) {
  const body = h('div', {}, h('div', { class: 'meta' }, 'Loading…'));
  const close = modal(`Versions of “${n.name}”`, body);
  try {
    const { current, revisions } = await api('GET', `/nodes/${n.id}/revisions`);
    body.replaceChildren(...revisions.map((r, i) => h('div', { class: 'vrow' },
      h('div', { class: 'grow' }, h('div', {}, fmtFull(r.created_at), r.id === current ? h('span', { class: 'badge', style: 'margin-left:8px;background:var(--accent-soft);color:var(--accent)' }, 'Current') : null),
        h('div', { class: 'meta' }, `${fmtSize(r.size)} · ${r.device_name || 'unknown device'}`)),
      h('button', { class: 'btn', onclick: () => (SHEETS.includes(ext(n.name)) ? openSheet({ ...n, size: r.size }, { manifest: r.manifest, fh: r.file_hash, readOnly: true, label: `${n.name} — ${fmtFull(r.created_at)}` }) : preview({ ...n, size: r.size }, r.manifest, r.file_hash, `${n.name} — ${fmtFull(r.created_at)}`)) }, 'View'),
      r.id !== current && h('button', { class: 'btn', onclick: async () => {
        try { await api('POST', `/nodes/${n.id}/revisions/${r.id}/restore`); close(); toast('Version restored. Your devices will update.'); render(); } catch (e) { fail(e); }
      } }, 'Restore'))));
  } catch (e) { close(); fail(e); }
}

// ======================================================================= export & convert
// The converter is a separate module, loaded the first time it is needed (it is ~100 KB).
let convMod = null;
const conv = () => (convMod ||= import('/convert.js').catch(() => {
  convMod = null;
  throw new AppError('OFFLINE', 'The converter could not be loaded. Check your connection and try again.');
}));
// Recently opened files stay decrypted in memory, so preview → export → download fetches once.
const blobCache = new Map();
function getBlob(n, manifest = n.manifest, fh = n.file_hash, onProgress) {
  const key = `${n.id}:${fh}`;
  if (blobCache.has(key)) { const p = blobCache.get(key); blobCache.delete(key); blobCache.set(key, p); return p; }
  const p = fetchContent(n, manifest, fh, onProgress);
  if ((n.size || 0) <= 50 * 1024 * 1024) {
    blobCache.set(key, p);
    p.catch(() => blobCache.delete(key));
    while (blobCache.size > 4) blobCache.delete(blobCache.keys().next().value);
  }
  return p;
}
let webpOK = null;
const canWebp = () => (webpOK ??= (() => { try { const c = document.createElement('canvas'); c.width = c.height = 1; return c.toDataURL('image/webp').startsWith('data:image/webp'); } catch { return false; } })());

async function exportMenu(anchor, n, opts = {}) {
  let C;
  try { C = await conv(); } catch (e) { return fail(e); }
  await sleep(0); // let the click that opened us finish before the menu appears
  const fmts = C.exportFormats(n.name).filter((f) => f !== 'webp' || canWebp());
  const entries = [{ label: `Original file (.${ext(n.name) || 'file'})`, run: () => download(n, opts.manifest, opts.fh) }];
  if (fmts.length) entries.push('-', ...fmts.map((f) => ({ label: `${C.FORMATS[f].label} (.${C.FORMATS[f].ext})`, run: () => exportAs(n, f, opts) })));
  else entries.push({ label: 'Other formats are not available for this file type', run: () => {} });
  showMenu(anchor?.isConnected ? anchor : $('#main') || document.body, entries);
}
async function exportAs(n, fmt, { manifest, fh, getWb, sheet, blob } = {}) {
  const t = h('div', { class: 'toast' }, `Preparing ${n.name}…`);
  $('#toasts').append(t);
  try {
    const C = await conv();
    const src = blob || await getBlob(n, manifest, fh, (p) => { t.textContent = `Decrypting ${n.name}… ${Math.round(p * 100)}%`; });
    t.textContent = `Making ${C.FORMATS[fmt].label}…`;
    await sleep(30); // paint the toast before the heavy work
    const r = await C.convert(src, n.name, fmt, { wb: getWb?.() || null, sheet });
    t.remove();
    await deliver(r.blob, r.name);
    if (r.note) toast(r.note, { ms: 8000 });
  } catch (e) { fail(e); } finally { t.remove(); }
}

// ======================================================================= offline drafts
// Edits saved while offline are kept on this device, encrypted with your key, and uploaded as soon
// as the server is reachable again. "auto" drafts are crash-recovery copies and are only offered on reopen.
async function saveDraft(n, baseRev, bytes, auto = false) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: te.encode(`draft:${n.id}`) }, state.keys.enc, bytes));
  await kv('readwrite', (st) => st.put({ id: n.id, name: n.name, parent_id: n.parent_id, base_rev: baseRev, iv, ct, at: Date.now(), auto }, `draft:${n.id}`));
}
async function loadDraft(id) {
  try {
    const d = await kv('readonly', (st) => st.get(`draft:${id}`));
    if (!d) return null;
    const bytes = new Uint8Array(await crypto.subtle.decrypt({ name: 'AES-GCM', iv: d.iv, additionalData: te.encode(`draft:${id}`) }, state.keys.enc, d.ct));
    return { ...d, bytes };
  } catch { return null; }
}
const dropDraft = (id) => kv('readwrite', (st) => st.delete(`draft:${id}`)).catch(() => {});
const listDrafts = () => kv('readonly', (st) => st.getAll(IDBKeyRange.bound('draft:', 'draft:￿'))).then((x) => x || []).catch(() => []);
/* ---------- offline outbox: changes made without a connection, synced in order on reconnect ---------- */
const isOffline = (e) => ['OFFLINE', 'HTTP_502', 'HTTP_503', 'HTTP_504'].includes(e?.code);
const isTmp = (id) => typeof id === 'string' && id.startsWith('tmp-');
const cacheGet = (path) => kv('readonly', (st) => st.get(`cache:${path}`)).catch(() => null);
const cachePut = (path, data) => kv('readwrite', (st) => st.put(data, `cache:${path}`)).catch(() => {});
let opSeq = 0;
const saveOp = (op) => kv('readwrite', (st) => st.put(op, `op:${op.seq}`));
const delOp = (op) => kv('readwrite', (st) => st.delete(`op:${op.seq}`)).catch(() => {});
async function loadOutbox() {
  const all = await kv('readonly', (st) => st.getAll(IDBKeyRange.bound('op:', 'op:\uffff'))).catch(() => []);
  state.ops = (all || []).filter((o) => o.user === state.me?.id).sort((a, b) => a.seq - b.seq);
}
async function enqueue(op) {
  op.seq = Date.now() * 1000 + (opSeq++ % 1000);
  op.user = state.me?.id;
  try { await saveOp(op); } catch {
    throw new AppError('STORAGE_FULL', 'This device has no room left to keep offline changes. Free some space or reconnect.');
  }
  state.ops.push(op);
  updateConn();
  return op;
}
const createOpFor = (tmpId) => state.ops.find((o) => o.tmpId === tmpId);

async function folderPath(id) {
  if (!isTmp(id)) return (await api('GET', `/nodes/${id}/path`)).path;
  const op = createOpFor(id);
  if (!op) throw new AppError('FILE_NOT_FOUND', 'This folder no longer exists.');
  return [...(await folderPath(op.parent_id)), { id, name: op.name }];
}
async function folderItems(id) {
  if (isTmp(id)) { if (!createOpFor(id)) throw new AppError('FILE_NOT_FOUND', 'This folder no longer exists.'); return []; }
  return (await api('GET', `/nodes/${id}/children`)).items;
}
// Show queued changes as if they had happened: new folders and files appear, renamed / moved /
// trashed items look that way, and every touched item carries a "Waiting to sync" badge.
function withPending(items, folderId) {
  let out = items.map((n) => ({ ...n }));
  for (const op of state.ops) {
    if (op.type === 'folder' || op.type === 'upload') {
      if (folderId == null || op.parent_id !== folderId) continue;
      if (op.type === 'upload' && op.node_id) { // new content for a file that is already there
        const n = out.find((x) => x.id === op.node_id);
        if (n) { n.pending = true; n.size = op.size; continue; }
      }
      out = out.filter((x) => !(x.pending && x.id === op.tmpId));
      out.push({ id: op.tmpId, kind: op.type === 'folder' ? 'folder' : 'file', name: op.name, size: op.size || 0, parent_id: op.parent_id, modified_at: op.seq / 1e6, pending: true });
    } else if (op.type === 'patch') {
      const i = out.findIndex((x) => x.id === op.node_id);
      const p = op.patch;
      if ('parent_id' in p && folderId != null) {
        if (i >= 0 && p.parent_id !== folderId) { out.splice(i, 1); continue; }
        if (i < 0 && p.parent_id === folderId && op.snapshot) { out.push({ ...op.snapshot, ...p, pending: true }); continue; }
      }
      if (i >= 0) Object.assign(out[i], p, { pending: true });
    } else if (op.type === 'delete') {
      out = out.filter((x) => x.id !== op.node_id);
    }
  }
  return out;
}

async function createFolder(parentId, name) {
  if (state.online && !isTmp(parentId)) {
    try { return await api('POST', '/folders', { parent_id: parentId, name }); } catch (e) { if (!isOffline(e)) throw e; }
  }
  const same = state.ops.find((o) => o.type === 'folder' && o.parent_id === parentId && o.name.toLowerCase() === name.toLowerCase());
  if (same) return { id: same.tmpId, name: same.name, existed: true, queued: true };
  const op = await enqueue({ type: 'folder', tmpId: `tmp-${crypto.randomUUID()}`, parent_id: parentId, name });
  return { id: op.tmpId, name, queued: true };
}
async function change(n, patch) {
  if (isTmp(n.id)) { // not on the server yet: just edit the queued creation
    const op = createOpFor(n.id);
    if (!op) throw new AppError('FILE_NOT_FOUND', 'This item no longer exists.');
    Object.assign(op, patch);
    await saveOp(op);
    return { ...n, ...patch, queued: true };
  }
  if (state.online && !isTmp(patch.parent_id)) {
    try { return await api('PATCH', `/nodes/${n.id}`, patch); } catch (e) { if (!isOffline(e)) throw e; }
  }
  const { pending, ...snapshot } = n;
  await enqueue({ type: 'patch', node_id: n.id, patch, snapshot });
  return { ...n, ...patch, queued: true };
}
async function trashNode(n) {
  if (state.online) {
    try { await api('DELETE', `/nodes/${n.id}${n.kind === 'file' && n.rev_id ? `?base_rev=${n.rev_id}` : ''}`); return false; } catch (e) { if (!isOffline(e)) throw e; }
  }
  await enqueue({ type: 'delete', node_id: n.id, base_rev: n.kind === 'file' ? n.rev_id : null, name: n.name });
  return true;
}
async function cancelPending(tmpId) {
  const gone = new Set([tmpId]);
  let grew = true;
  while (grew) { // a cancelled folder takes everything queued inside it along
    grew = false;
    for (const o of state.ops) if (o.tmpId && !gone.has(o.tmpId) && gone.has(o.parent_id)) { gone.add(o.tmpId); grew = true; }
  }
  const drop = state.ops.filter((o) => gone.has(o.tmpId) || gone.has(o.node_id) || gone.has(o.parent_id) || gone.has(o.patch?.parent_id));
  for (const o of drop) await delOp(o);
  state.ops = state.ops.filter((o) => !drop.includes(o));
  updateConn();
}
async function queueUpload(file, parentId, existing) {
  const bytes = new Uint8Array(await file.arrayBuffer());
  const prev = state.ops.find((o) => o.type === 'upload' && o.parent_id === parentId && o.name === file.name);
  const tmpId = prev?.tmpId || `tmp-${crypto.randomUUID()}`;
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: te.encode(`op:${tmpId}`) }, state.keys.enc, bytes));
  if (prev) { // uploading the same file again while still offline: keep only the newest copy
    Object.assign(prev, { iv, ct, size: file.size });
    try { await saveOp(prev); } catch { throw new AppError('STORAGE_FULL', 'This device has no room left to keep offline changes. Free some space or reconnect.'); }
    return prev;
  }
  return enqueue({ type: 'upload', tmpId, parent_id: parentId, name: file.name, size: file.size, iv, ct, node_id: existing?.id || null, base_rev: existing?.rev_id || null });
}

let outboxBusy = false;
async function flushOutbox() {
  if (outboxBusy || !state.keys || !state.ops.length) return;
  outboxBusy = true;
  let done = 0;
  const notes = [];
  try {
    while (state.ops.length) {
      const op = state.ops[0];
      try {
        if (op.type === 'folder') {
          const r = await api('POST', '/folders', { parent_id: op.parent_id, name: op.name });
          await remap(op.tmpId, r.id);
        } else if (op.type === 'upload') {
          const bytes = new Uint8Array(await crypto.subtle.decrypt({ name: 'AES-GCM', iv: op.iv, additionalData: te.encode(`op:${op.tmpId}`) }, state.keys.enc, op.ct));
          const file = new File([bytes], op.name);
          let r;
          try { r = await uploadFile(file, op.parent_id, undefined, op.node_id ? { id: op.node_id, rev_id: op.base_rev } : null); } catch (e) {
            if (e.code !== 'FILE_NOT_FOUND') throw e; // file or folder deleted meanwhile: keep the content anyway
            try { r = await uploadFile(file, op.parent_id); } catch (e2) { if (e2.code !== 'FILE_NOT_FOUND') throw e2; r = await uploadFile(file, 'root'); }
          }
          if (r.status === 'conflict') notes.push(`“${op.name}” changed on another device too, so yours was kept as “${r.node.name}”.`);
          await remap(op.tmpId, r.node.id);
        } else if (op.type === 'patch') {
          await api('PATCH', `/nodes/${op.node_id}`, op.patch);
        } else if (op.type === 'delete') {
          await api('DELETE', `/nodes/${op.node_id}${op.base_rev ? `?base_rev=${op.base_rev}` : ''}`);
        }
        done++;
      } catch (e) {
        if (isOffline(e) || e.code === 'DEVICE_REVOKED' || e.code === 'AUTHENTICATION_FAILED') break; // try again later
        // The server said no (item gone, changed elsewhere…): this change cannot apply any more.
        notes.push(`Could not sync a change to “${op.name || op.snapshot?.name || 'an item'}”: ${e.message}`);
        console.warn('offline change dropped', op, e);
      }
      await delOp(op);
      state.ops = state.ops.filter((o) => o !== op);
    }
  } finally {
    outboxBusy = false;
    updateConn();
  }
  if (done) toast(`${done} offline change${done === 1 ? '' : 's'} synced.`);
  for (const m of notes) toast(m, { ms: 9000 });
  if (done || notes.length) render({ quiet: true });
}
// A folder made offline now exists on the server: point everything queued inside it at the real folder.
async function remap(tmpId, realId) {
  if (!tmpId) return;
  for (const o of state.ops) {
    let hit = false;
    if (o.parent_id === tmpId) { o.parent_id = realId; hit = true; }
    if (o.node_id === tmpId) { o.node_id = realId; hit = true; }
    if (o.patch?.parent_id === tmpId) { o.patch.parent_id = realId; hit = true; }
    if (hit) await saveOp(o);
  }
  if (state.route.id === tmpId) history.replaceState(null, '', `#/files/${realId}`), state.route.id = realId;
}
async function syncAll() {
  await flushOutbox();
  if (!state.ops.length) await flushDrafts();
}

let flushing = false;
async function flushDrafts() {
  if (flushing || !state.keys) return;
  flushing = true;
  try {
    for (const d of await listDrafts()) {
      if (d.auto || openEditors.has(d.id)) continue;
      const full = await loadDraft(d.id);
      if (!full) continue; // made by another account on this browser
      const file = new File([full.bytes], d.name);
      try {
        let r;
        try { r = await uploadFile(file, d.parent_id, undefined, { id: d.id, rev_id: d.base_rev }); } catch (e) {
          if (e.code !== 'FILE_NOT_FOUND') throw e;
          // The file was deleted meanwhile: keep the edits as a new file (in its folder, or at the top).
          try { r = await uploadFile(file, d.parent_id); } catch (e2) { if (e2.code !== 'FILE_NOT_FOUND') throw e2; r = await uploadFile(file, 'root'); }
        }
        await dropDraft(d.id);
        toast(r.status === 'conflict' ? `Offline edits to “${d.name}” uploaded as “${r.node.name}” — the file changed on another device meanwhile.` : `Offline edits to “${d.name}” are uploaded.`, { ms: 8000 });
        render({ quiet: true });
      } catch (e) {
        if (['OFFLINE', 'HTTP_502', 'HTTP_503', 'HTTP_504'].includes(e.code)) break;
        console.warn('draft upload failed', e);
      }
    }
  } finally { flushing = false; }
}
addEventListener('online', () => setTimeout(syncAll, 800));

// ======================================================================= spreadsheet editor
const openEditors = new Set();
async function openSheet(n, { manifest, fh, readOnly = false, label } = {}) {
  const status = h('div', { class: 'meta', style: 'padding:28px' }, 'Opening…');
  const wrap = h('div', { class: 'sheet' }, status);
  const info = h('span', { class: 'meta sheet-info' });
  const exp = h('button', { class: 'btn', 'data-menu': true, disabled: true }, 'Export ▾');
  const saveBtn = h('button', { class: 'btn primary', disabled: true }, readOnly ? 'Read only' : 'Saved');
  let C, wb, blob, si = 0, unsaved = false, saving = false, baseRev = n.rev_id, autoTimer = null;
  const undo = [];
  const guard = (e) => { if (unsaved) { e.preventDefault(); e.returnValue = ''; } };
  // Ctrl+S saves from anywhere in the editor (after clicking a sheet tab focus is on the page), not only from the grid.
  const onKey = (e) => {
    if (e.defaultPrevented || !(e.ctrlKey || e.metaKey) || (e.key !== 's' && e.key !== 'S')) return;
    if (e.target !== document.body && !wrap.closest('.modal')?.contains(e.target)) return;
    e.preventDefault(); finishEdit(true); save();
  };
  const onHide = () => { if (document.visibilityState === 'hidden' && unsaved) autoDraft(); };
  const close = modal(label || n.name, wrap, {
    wide: true, cls: 'sheet-modal', footer: [info, exp, readOnly ? null : saveBtn],
    beforeClose: async () => {
      if (!unsaved) return true;
      const ok = await confirmDialog('Discard changes?', `Your changes to “${n.name}” are not saved.`, 'Discard', true);
      if (ok) dropDraft(n.id);
      return ok;
    },
    onClose: () => {
      openEditors.delete(n.id);
      clearTimeout(autoTimer);
      removeEventListener('beforeunload', guard);
      document.removeEventListener('visibilitychange', onHide);
      document.removeEventListener('keydown', onKey);
    },
  });
  const titleEl = wrap.closest('.modal').querySelector('header h3');
  if (!readOnly) { openEditors.add(n.id); addEventListener('beforeunload', guard); document.addEventListener('visibilitychange', onHide); document.addEventListener('keydown', onKey); }
  try {
    C = await conv();
    const draft = readOnly ? null : await loadDraft(n.id);
    if (draft) {
      blob = new Blob([draft.bytes]);
      baseRev = draft.base_rev;
      toast(draft.auto ? 'Recovered changes you had not saved.' : 'Opened your offline edits (not uploaded yet).', { ms: 6000 });
    } else {
      blob = await getBlob(n, manifest, fh, (p) => { status.textContent = `Decrypting… ${Math.round(p * 100)}%`; });
    }
    status.textContent = 'Reading spreadsheet…';
    await sleep(0);
    wb = await C.openWorkbook(blob, n.name);
    if (draft) setState(draft.auto ? 'unsaved' : 'draft');
  } catch (e) { openEditors.delete(n.id); close(true); return fail(e); }
  exp.disabled = false;
  exp.onclick = () => exportMenu(exp, n, { manifest, fh, blob, getWb: () => wb, sheet: si });

  function setState(s) {
    unsaved = s === 'unsaved';
    if (readOnly) return;
    saveBtn.disabled = s !== 'unsaved' && s !== 'draft';
    saveBtn.textContent = { unsaved: 'Save', saved: 'Saved ✓', saving: 'Saving…', draft: 'Upload now' }[s];
    if (s === 'saving') saveBtn.disabled = true;
    info.textContent = s === 'draft' ? 'Saved on this device — uploads when you are back online' : s === 'unsaved' ? 'Unsaved changes' : '';
    info.classList.toggle('warn', s !== 'saved');
  }
  function autoDraft() {
    if (readOnly || !unsaved) return;
    const bytes = wb.type === 'csv' ? C.saveCsv(wb, { keep: true }) : null;
    (bytes ? Promise.resolve(bytes) : C.saveXlsx(wb, { keep: true })).then((b) => (unsaved ? saveDraft(n, baseRev, b, true) : null)).catch(() => {});
  }

  // ---- layout
  const ref = h('div', { class: 'ref' }, 'A1');
  const fx = h('input', { class: 'fx', 'aria-label': 'Cell contents', spellcheck: 'false', autocomplete: 'off', readonly: readOnly });
  const tabs = h('div', { class: 'tabs', role: 'tablist' });
  const grid = h('div', { class: 'grid', tabindex: '0', role: 'grid', 'aria-label': 'Spreadsheet' });
  const more = h('button', { class: 'btn small more-rows' }, 'Show more rows');
  wrap.replaceChildren(h('div', { class: 'fxbar' }, ref, h('span', { class: 'fxi' }, 'fx'), fx), grid, tabs);
  let tds = [], nR = 0, nC = 0, limit = 300, sel = { r: 0, c: 0 }, editing = null;

  const sheet = () => wb.sheets[si];
  const cellAt = (r, c) => sheet().rows[r]?.[c] || null;
  function paintCell(r, c) {
    const td = tds[r]?.[c];
    if (!td || editing?.td === td) return;
    const cell = cellAt(r, c);
    const v = cell ? (cell.f != null && cell.calc !== undefined ? cell.calc : cell.v) : null;
    const shown = C.display(cell, wb.d1904);
    // Like Excel's General format: long decimals are shortened in the grid (the exact value is kept).
    td.textContent = typeof v === 'number' && !cell.k && shown.length > 11 && shown.includes('.') && !shown.includes('e')
      ? String(parseFloat(v.toPrecision(10))) : shown;
    td.className = typeof v === 'number' ? 'n' : v && typeof v === 'object' ? 'err' : '';
    if (r === sel.r && c === sel.c) td.classList.add('sel');
  }
  function build() {
    const sh = sheet();
    const { rows, cols } = C.sheetSize(sh);
    nR = Math.max(rows + 20, 60); nC = Math.min(Math.max(cols + 4, 10), 300);
    const shownR = Math.min(nR, limit);
    const table = h('table');
    const head = h('tr', {}, h('th', { class: 'corner' }));
    for (let c = 0; c < nC; c++) head.append(h('th', {}, C.colName(c)));
    table.append(h('thead', {}, head));
    const body = h('tbody');
    tds = [];
    for (let r = 0; r < shownR; r++) {
      const tr = h('tr', {}, h('th', {}, String(r + 1)));
      const line = [];
      for (let c = 0; c < nC; c++) { const td = document.createElement('td'); td.dataset.r = r; td.dataset.c = c; line.push(td); tr.append(td); }
      tds.push(line);
      body.append(tr);
    }
    table.append(body);
    grid.replaceChildren(...[table, shownR < nR || rows >= limit ? more : null].filter(Boolean));
    more.textContent = `Show more rows (${shownR.toLocaleString()} of ${Math.max(nR, rows).toLocaleString()} shown)`;
    for (let r = 0; r < shownR; r++) for (let c = 0; c < nC; c++) paintCell(r, c);
    sel = { r: Math.min(sel.r, shownR - 1), c: Math.min(sel.c, nC - 1) };
    select(sel.r, sel.c, false);
    const hiddenNote = sh.hidden ? ' · hidden sheet' : '';
    if (readOnly) info.textContent = `Read only${hiddenNote}`;
  }
  more.onclick = () => { limit += 500; nR = Math.max(nR, limit); build(); };
  function buildTabs() {
    tabs.replaceChildren(...wb.sheets.map((s, i) => h('button', { role: 'tab', class: `tab${i === si ? ' on' : ''}${s.hidden ? ' hid' : ''}`, 'aria-selected': String(i === si), onclick: () => { if (i === si) return; finishEdit(true); si = i; limit = 300; sel = { r: 0, c: 0 }; buildTabs(); build(); grid.scrollTo(0, 0); } }, s.name)));
    tabs.hidden = wb.sheets.length < 2;
  }
  function select(r, c, scroll = true) {
    r = Math.max(0, Math.min(r, tds.length - 1)); c = Math.max(0, Math.min(c, nC - 1));
    tds[sel.r]?.[sel.c]?.classList.remove('sel');
    sel = { r, c };
    const td = tds[r][c];
    td.classList.add('sel');
    ref.textContent = C.refName(r, c);
    if (document.activeElement !== fx) fx.value = C.rawInput(cellAt(r, c), wb.d1904);
    if (scroll) td.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  }
  // ---- edits
  function put(s, r, c, cell) {
    const sh = wb.sheets[s];
    while (sh.rows.length <= r) sh.rows.push([]);
    sh.rows[r] ||= [];
    const row = sh.rows[r];
    while (row.length < c) row.push(null);
    row[c] = cell;
    (sh.dirty ||= new Set()).add(`${r},${c}`);
  }
  function apply(changes) { // [{r, c, text}] on the current sheet, one undo step
    const step = [];
    for (const { r, c, text } of changes) {
      const prev = cellAt(r, c);
      if (text === C.rawInput(prev, wb.d1904)) continue;
      step.push({ s: si, r, c, prev });
      put(si, r, c, C.cellFromInput(wb, text, prev));
    }
    if (!step.length) return;
    undo.push(step);
    if (undo.length > 200) undo.shift();
    changed();
  }
  function changed() {
    try { C.recalc(wb); } catch (e) { console.error(e); }
    const { rows } = C.sheetSize(sheet());
    if (rows + 5 > nR && tds.length < limit) build(); else for (let r = 0; r < tds.length; r++) for (let c = 0; c < nC; c++) paintCell(r, c);
    if (document.activeElement !== fx) fx.value = C.rawInput(cellAt(sel.r, sel.c), wb.d1904);
    setState('unsaved');
    clearTimeout(autoTimer);
    autoTimer = setTimeout(autoDraft, 4000); // crash-recovery copy, kept only on this device
  }
  function undoLast() {
    const step = undo.pop();
    if (!step) return toast('Nothing to undo.');
    for (const { s, r, c, prev } of step.reverse()) put(s, r, c, prev);
    if (step[0].s !== si) { si = step[0].s; buildTabs(); build(); }
    select(step[0].r, step[0].c);
    changed();
  }
  function startEdit(initial) {
    if (readOnly) return;
    finishEdit(true);
    const td = tds[sel.r][sel.c];
    const input = h('input', { class: 'cell-edit', spellcheck: 'false', autocomplete: 'off', value: initial ?? C.rawInput(cellAt(sel.r, sel.c), wb.d1904) });
    editing = { td, input, r: sel.r, c: sel.c };
    td.classList.add('editing');
    td.replaceChildren(input);
    input.focus();
    const end = input.value.length; input.setSelectionRange(end, end);
    input.addEventListener('input', () => { fx.value = input.value; });
    input.addEventListener('keydown', (e) => {
      e.stopPropagation();
      if (e.key === 'Escape') { e.preventDefault(); finishEdit(false); grid.focus(); }
      else if (e.key === 'Enter') { e.preventDefault(); finishEdit(true); select(sel.r + (e.shiftKey ? -1 : 1), sel.c); grid.focus(); }
      else if (e.key === 'Tab') { e.preventDefault(); finishEdit(true); select(sel.r, sel.c + (e.shiftKey ? -1 : 1)); grid.focus(); }
      else if ((e.key === 's' || e.key === 'S') && (e.ctrlKey || e.metaKey)) { e.preventDefault(); finishEdit(true); save(); }
    });
    input.addEventListener('blur', () => { if (editing?.input === input) finishEdit(true); });
  }
  function finishEdit(keep) {
    if (!editing) return;
    const { td, input, r, c } = editing;
    editing = null;
    td.classList.remove('editing');
    if (keep) apply([{ r, c, text: input.value }]);
    paintCell(r, c);
    if (r === sel.r && c === sel.c) td.classList.add('sel');
  }
  // ---- input wiring
  grid.addEventListener('mousedown', (e) => { if (e.target.closest('td') && !e.target.closest('.cell-edit')) e.preventDefault(); });
  grid.addEventListener('click', (e) => {
    const td = e.target.closest('td');
    if (!td || td.classList.contains('editing')) return;
    const r = +td.dataset.r, c = +td.dataset.c;
    if (document.activeElement === fx) commitFx(); // clicking away from the formula bar keeps what was typed there
    else if (r === sel.r && c === sel.c && !readOnly) return startEdit(); // second tap edits (works on phones)
    finishEdit(true);
    select(r, c, false);
    grid.focus({ preventScroll: true });
  });
  grid.addEventListener('dblclick', (e) => { if (e.target.closest('td') && !editing) startEdit(); });
  grid.addEventListener('keydown', (e) => {
    if (editing) return;
    const k = e.key, mod = e.ctrlKey || e.metaKey;
    const mv = { ArrowUp: [-1, 0], ArrowDown: [1, 0], ArrowLeft: [0, -1], ArrowRight: [0, 1] }[k];
    if (mv) { e.preventDefault(); select(sel.r + mv[0] * (mod ? 50 : 1), sel.c + mv[1] * (mod ? 10 : 1)); return; }
    if (k === 'Tab') { e.preventDefault(); select(sel.r, sel.c + (e.shiftKey ? -1 : 1)); return; }
    if (k === 'Enter') { e.preventDefault(); if (e.shiftKey) select(sel.r - 1, sel.c); else startEdit(); return; }
    if (k === 'F2') { e.preventDefault(); startEdit(); return; }
    if (k === 'Home') { e.preventDefault(); select(mod ? 0 : sel.r, 0); return; }
    if (k === 'PageDown' || k === 'PageUp') { e.preventDefault(); select(sel.r + (k === 'PageDown' ? 20 : -20), sel.c); return; }
    if (mod && (k === 'z' || k === 'Z')) { e.preventDefault(); if (!readOnly) undoLast(); return; }
    if (mod && (k === 's' || k === 'S')) { e.preventDefault(); save(); return; }
    if ((k === 'Delete' || k === 'Backspace') && !readOnly) { e.preventDefault(); apply([{ r: sel.r, c: sel.c, text: '' }]); return; }
    if (k.length === 1 && !mod && !e.altKey && !readOnly) { e.preventDefault(); startEdit(k); }
  });
  grid.addEventListener('copy', (e) => {
    if (editing) return;
    e.clipboardData.setData('text/plain', C.display(cellAt(sel.r, sel.c), wb.d1904));
    e.preventDefault();
  });
  grid.addEventListener('paste', (e) => {
    if (editing || readOnly) return;
    const text = e.clipboardData.getData('text/plain');
    if (!text) return;
    e.preventDefault();
    const lines = text.replace(/\r\n?/g, '\n').replace(/\n$/, '').split('\n');
    const changes = [];
    lines.forEach((line, i) => line.split('\t').forEach((v, j) => changes.push({ r: sel.r + i, c: sel.c + j, text: v })));
    if (changes.length > 20000) return toast('That is too much to paste at once.', { bad: true });
    apply(changes);
  });
  // The formula bar edits the selected cell; it commits only when its text was actually changed.
  let fxDirty = false;
  function commitFx() { if (!fxDirty) return; fxDirty = false; if (!readOnly) apply([{ r: sel.r, c: sel.c, text: fx.value }]); }
  fx.addEventListener('focus', () => { finishEdit(true); fxDirty = false; fx.value = C.rawInput(cellAt(sel.r, sel.c), wb.d1904); });
  fx.addEventListener('input', () => { fxDirty = true; });
  fx.addEventListener('keydown', (e) => {
    e.stopPropagation();
    if (e.key === 'Enter' || e.key === 'Tab') {
      e.preventDefault();
      commitFx();
      select(e.key === 'Enter' ? sel.r + (e.shiftKey ? -1 : 1) : sel.r, e.key === 'Tab' ? sel.c + (e.shiftKey ? -1 : 1) : sel.c);
      grid.focus({ preventScroll: true });
    } else if (e.key === 'Escape') { e.preventDefault(); fxDirty = false; fx.value = C.rawInput(cellAt(sel.r, sel.c), wb.d1904); grid.focus({ preventScroll: true }); }
    else if ((e.key === 's' || e.key === 'S') && (e.ctrlKey || e.metaKey)) { e.preventDefault(); commitFx(); save(); }
  });
  fx.addEventListener('blur', commitFx);

  // ---- save
  async function save() {
    finishEdit(true);
    commitFx();
    if (readOnly || saving) return;
    const hasDraft = !unsaved && saveBtn.textContent === 'Upload now';
    if (!unsaved && !hasDraft) return;
    saving = true;
    setState('saving');
    let bytes;
    try { bytes = wb.type === 'csv' ? C.saveCsv(wb) : await C.saveXlsx(wb); } catch (e) { saving = false; setState('unsaved'); return fail(e); }
    const file = new File([bytes], n.name);
    try {
      let r;
      try { r = await uploadFile(file, n.parent_id, (p) => { saveBtn.textContent = `Saving… ${Math.round(p * 100)}%`; }, { id: n.id, rev_id: baseRev }); } catch (e) {
        if (e.code !== 'FILE_NOT_FOUND') throw e;
        r = await uploadFile(file, n.parent_id).catch((e2) => { if (e2.code === 'FILE_NOT_FOUND') return uploadFile(file, 'root'); throw e2; });
        toast(`“${n.name}” had been deleted, so your edits were saved as a new file.`, { ms: 8000 });
      }
      await dropDraft(n.id);
      if (r.status === 'conflict') toast(`“${n.name}” was changed on another device, so your edits were saved as “${r.node.name}”. Both are kept.`, { ms: 10000 });
      const oldId = n.id;
      Object.assign(n, r.node);
      if (n.id !== oldId) { openEditors.delete(oldId); openEditors.add(n.id); }
      baseRev = n.rev_id;
      blob = new Blob([bytes]);
      titleEl.textContent = n.name;
      setState('saved');
      render({ quiet: true });
    } catch (e) {
      if (['OFFLINE', 'HTTP_502', 'HTTP_503', 'HTTP_504'].includes(e.code)) {
        try { await saveDraft(n, baseRev, bytes); setState('draft'); toast('You are offline. Your changes are saved on this device and will upload automatically.', { ms: 8000 }); } catch (e2) { setState('unsaved'); fail(e2); }
      } else { setState('unsaved'); fail(e); }
    } finally { saving = false; }
  }
  saveBtn.onclick = save;
  buildTabs();
  build();
  grid.focus({ preventScroll: true });
  if (readOnly) fx.placeholder = 'Read only';
}

// ======================================================================= uploads
let dropFolder = null;
function enableDrop(folderId) { dropFolder = folderId; }
let dragDepth = 0;
addEventListener('dragenter', (e) => { if (!dropFolder || !e.dataTransfer?.types.includes('Files')) return; dragDepth++; $('#drop')?.classList.add('on'); });
addEventListener('dragleave', () => { if (--dragDepth <= 0) { dragDepth = 0; $('#drop')?.classList.remove('on'); } });
addEventListener('dragover', (e) => { if (dropFolder) e.preventDefault(); });
addEventListener('drop', async (e) => {
  if (!dropFolder) return;
  e.preventDefault(); dragDepth = 0; $('#drop')?.classList.remove('on');
  const entries = [...e.dataTransfer.items].map((i) => i.webkitGetAsEntry?.()).filter(Boolean);
  const files = [];
  async function walk(entry, path) {
    if (entry.isFile) files.push({ file: await new Promise((r, j) => entry.file(r, j)), path });
    else if (entry.isDirectory) {
      const reader = entry.createReader();
      let batch;
      do {
        batch = await new Promise((r, j) => reader.readEntries(r, j));
        for (const child of batch) await walk(child, path ? `${path}/${entry.name}` : entry.name);
      } while (batch.length);
    }
  }
  if (entries.length) for (const en of entries) await walk(en, '');
  else files.push(...[...e.dataTransfer.files].map((f) => ({ file: f, path: '' })));
  startUploads(files, dropFolder);
});

let uploadPanel = null, activeUploads = 0, failedUploads = false;
async function startUploads(list, folderId) {
  if (!list.length) return;
  activeUploads++;
  if (!uploadPanel) {
    failedUploads = false;
    uploadPanel = h('div', { class: 'uploads', role: 'region', 'aria-label': 'Uploads' }, h('header', {}, h('span', { id: 'up-title' }, 'Uploading'),
      h('button', { class: 'btn ghost icon', 'aria-label': 'Hide uploads', onclick: () => { uploadPanel.remove(); uploadPanel = null; failedUploads = false; } }, icon('close'))));
    document.body.append(uploadPanel);
  }
  const folderIds = new Map([['', folderId]]);
  async function folderFor(path) {
    if (folderIds.has(path)) return folderIds.get(path);
    const parts = path.split('/');
    const parent = await folderFor(parts.slice(0, -1).join('/'));
    const f = await createFolder(parent, parts[parts.length - 1]);
    folderIds.set(path, f.id);
    return f.id;
  }
  const rows = list.map(({ file }) => {
    const bar = h('i');
    const label = h('div', {}, file.name);
    const el = h('div', { class: 'u' }, label, h('div', { class: 'bar' }, bar));
    uploadPanel.append(el);
    return { bar, label, el };
  });
  const children = new Map();
  async function existingFile(parent, name) {
    if (!children.has(parent)) children.set(parent, withPending(await folderItems(parent).catch(() => []), parent));
    return children.get(parent).find((x) => x.kind === 'file' && x.name.toLowerCase() === name.toLowerCase()) || null;
  }
  let ok = 0;
  for (let i = 0; i < list.length; i++) {
    const { file, path } = list[i];
    const r = rows[i];
    try {
      const parent = await folderFor(path);
      const existing = await existingFile(parent, file.name);
      let res;
      try {
        if (!state.online || isTmp(parent)) throw new AppError('OFFLINE', OFFLINE_MSG);
        res = await uploadFile(file, parent, (p) => { r.bar.style.width = `${Math.round(p * 100)}%`; }, existing && !isTmp(existing.id) ? existing : null);
      } catch (e) {
        if (!isOffline(e)) throw e;
        await queueUpload(file, parent, existing && !isTmp(existing.id) ? existing : null);
        r.bar.style.width = '100%';
        r.label.textContent = `${file.name} — saved here, uploads when you are back online`;
        ok++;
        continue;
      }
      r.label.textContent = res.status === 'conflict' ? `${file.name} changed elsewhere meanwhile — saved as “${res.node.name}”`
        : res.status === 'updated' ? `${res.node.name} ✓ new version` : res.status === 'unchanged' ? `${res.node.name} ✓ already up to date` : `${res.node.name} ✓`;
      ok++;
    } catch (e) {
      r.label.textContent = `${file.name} — ${e.message}`;
      r.label.style.color = 'var(--danger)';
    }
  }
  const t = uploadPanel?.querySelector('#up-title');
  if (t) t.textContent = state.online ? `${ok} of ${list.length} uploaded` : `${ok} of ${list.length} saved — will upload when online`;
  activeUploads--;
  if (ok < list.length) failedUploads = true;
  if (!activeUploads && !failedUploads) {
    setTimeout(() => { if (!activeUploads && uploadPanel) { uploadPanel.remove(); uploadPanel = null; } }, 6000);
  }
  render({ quiet: true });
}

// ======================================================================= devices, activity, storage, settings
async function viewDevices() {
  enableDrop(null);
  const { current, devices } = await api('GET', '/devices');
  const list = h('div', { class: 'list' });
  for (const d of devices) {
    const revoked = !!d.revoked_at;
    list.append(h('div', { class: 'drow', style: revoked ? 'opacity:.55' : '' },
      h('div', {}, h('div', { class: 't' }, d.name, d.id === current ? h('span', { class: 'badge', style: 'margin-left:8px;background:var(--accent-soft);color:var(--accent)' }, 'This browser') : null),
        h('div', { class: 'meta' }, `${d.platform} · ${revoked ? `removed ${fmtTime(d.revoked_at)}` : `last active ${fmtTime(d.last_seen_at)}`} · added ${fmtTime(d.created_at)}`)),
      revoked ? h('span', { class: 'meta' }, 'Removed') : h('button', { class: 'btn danger', onclick: async () => {
        if (!(await confirmDialog('Remove device?', `“${d.name}” will be signed out immediately and can no longer reach your files. Files already on it are not erased.`, 'Remove', true))) return;
        try { await api('DELETE', `/devices/${d.id}`); if (d.id === current) return forgetSession(); render(); } catch (e) { fail(e); }
      } }, d.id === current ? 'Sign out' : 'Remove')));
  }
  const add = h('button', { class: 'btn primary', onclick: connectDevice }, '+ Connect a new device');
  const dl = standalone() ? null : h('button', { class: 'btn', onclick: downloadApp }, '⬇ Download app');
  return [h('h2', { class: 'title' }, 'Devices'), h('p', { class: 'sub' }, 'Every device signed in to your OneSpace. Remove one you lost or no longer use.'),
    h('div', { style: 'display:flex;gap:8px;flex-wrap:wrap;margin:0 0 16px' }, add, dl), list];
}
// "Connect a new device": a QR code the phone camera scans; the page it opens installs the OneSpace app.
async function connectDevice() {
  let lan = {};
  try { lan = await api('GET', '/lan'); } catch {}
  const body = h('div', {});
  if (!lan.setup) {
    body.append(h('p', { class: 'sub' }, 'Phone access is off on this laptop. Open OneSpace from its Desktop icon (or run the installer again) to turn it on.'));
  } else if (isIOS() || /Android/i.test(navigator.userAgent)) {
    body.append(h('p', { class: 'sub' }, 'Open this link on the new phone (same Wi-Fi as the laptop). It installs the OneSpace app:'),
      h('pre', { style: 'background:var(--sunk);padding:12px 14px;border-radius:8px;overflow:auto;font:13px/1.6 var(--mono);margin:8px 0 0' }, lan.setup));
  } else {
    body.append(
      h('div', { style: 'text-align:center' },
        h('img', { src: '/connect/qr.svg', alt: 'QR code for ' + lan.setup, width: 220, height: 220, style: 'display:inline-block;margin:4px 0 8px;border-radius:12px;background:#fff;padding:6px' }),
        h('div', { style: 'font:13px var(--mono);opacity:.8' }, lan.setup)),
      h('ol', { class: 'sub', style: 'margin:14px 0 0;padding-left:20px;line-height:1.7' },
        h('li', {}, 'Put the phone on the same Wi-Fi as this laptop.'),
        h('li', {}, 'Open the phone Camera, point it at the code and tap the link. (Or send the link above on WhatsApp.)'),
        h('li', {}, 'Follow the page: it installs the OneSpace app. iPhone: Safari. Android: Chrome.'),
        h('li', {}, 'Open the app and sign in with your code. It then shows up in this list.')));
  }
  const close = modal('Connect a new device', body, { footer: [h('button', { class: 'btn primary', onclick: () => { close(); render(); } }, 'Done')] });
}
// "Download app": installs OneSpace as an app on this device when the browser allows it, otherwise says why and what to do.
async function downloadApp() {
  if (standalone()) return toast('You are already using the OneSpace app.');
  if (installOffer) return installApp();
  const android = /Android/i.test(navigator.userAgent), ios = isIOS();
  const phoneLink = location.origin.startsWith('https://') && !/^https:\/\/(localhost|127\.)/.test(location.origin);
  let lan = {};
  try { lan = await api('GET', '/lan'); } catch {}
  const onLan = lan.url && location.origin === lan.url;
  const step = (...k) => h('li', {}, ...k);
  const body = h('div', {});
  if (android || ios) {
    if (onLan && lan.setup) {
      const cert = lan.setup + (ios ? '/OneSpace.mobileconfig' : '/OneSpace-certificate.crt');
      body.append(h('p', { class: 'sub' }, ios
        ? 'Safari can add OneSpace to your home screen once this iPhone trusts OneSpace (one time):'
        : 'Chrome only installs OneSpace once this phone trusts it. If your address bar shows a red ✖ or “Not secure”, do this once:'),
      h('ol', { class: 'sub', style: 'margin:10px 0 0;padding-left:20px;line-height:1.7' },
        step(h('a', { href: cert, target: '_blank', rel: 'noopener' }, ios ? 'Download the OneSpace profile' : 'Download the OneSpace certificate')),
        ios ? step('Settings → Profile Downloaded → Install. Then Settings → General → About → Certificate Trust Settings → turn on OneSpace.')
          : step('Settings → Security → More security settings → Encryption & credentials → Install a certificate → CA certificate → pick the file.'),
        step(ios ? 'Close Safari, open OneSpace again.' : 'Close Chrome fully (swipe it away), open OneSpace again.'),
        ios ? step('Tap Share (the square with an arrow) → Add to Home Screen.') : step('Tap ⬇ Download app again (or Chrome menu ⋮ → Add to Home screen → Install).')));
    } else {
      body.append(h('p', { class: 'sub' }, ios ? 'In Safari tap Share → Add to Home Screen.' : 'In Chrome tap the menu ⋮ → Add to Home screen → Install.'));
    }
  } else {
    body.append(h('p', { class: 'sub' }, phoneLink || location.hostname === 'localhost' || location.hostname === '127.0.0.1'
      ? 'In Edge or Chrome, click the install icon at the right end of the address bar (or menu ⋯ → Apps → Install OneSpace). On the laptop running OneSpace, the Desktop icon already opens it as an app.'
      : 'Your browser does not offer to install OneSpace from this address.'));
    if (lan.setup) body.append(h('p', { class: 'sub', style: 'margin:12px 0 0' }, 'For a phone, use “Connect a phone”: scan the code and it installs the app.'));
  }
  const close = modal('Download the OneSpace app', body, { footer: [
    !android && !ios && lan.setup ? h('button', { class: 'btn', onclick: () => { close(); connectDevice(); } }, 'Connect a phone') : null,
    h('button', { class: 'btn primary', onclick: () => close() }, 'OK')] });
}
const VERB = { create: 'created', created: 'added', update: 'changed', updated: 'changed', restored: 'restored', restore: 'restored', delete: 'deleted', move: 'moved', rename: 'renamed', favorite: 'starred', conflict: 'saved a conflict copy of', resolve: 'resolved' };
async function viewActivity() {
  enableDrop(null);
  const { items } = await api('GET', '/activity');
  const list = h('div', { class: 'list' });
  for (const a of items) {
    list.append(h('div', { class: 'drow' }, h('div', {}, h('span', { class: 't' }, a.device_name || 'A device'), ` ${VERB[a.op] || a.op} `, h('strong', {}, a.name || 'an item')), h('span', { class: 'meta', title: a.at }, fmtTime(a.at))));
  }
  return [h('h2', { class: 'title' }, 'Sync activity'), h('p', { class: 'sub' }, 'The latest changes from all your devices.'),
    items.length ? list : h('div', { class: 'list' }, h('div', { class: 'empty' }, h('strong', {}, 'No activity yet')))];
}
async function viewStorage() {
  enableDrop(null);
  const u = await api('GET', '/storage/usage');
  const card = (k, v, s) => h('div', { class: 'card' }, h('div', { class: 'k' }, k), h('div', { class: 'v' }, v), s && h('div', { class: 's' }, s));
  const cards = h('div', { class: 'cards' },
    card('Files', u.files.toLocaleString(), `${u.folders.toLocaleString()} folders · ${fmtSize(u.file_bytes)}`),
    card('Stored on server', fmtSize(u.stored_bytes), `${u.revisions.toLocaleString()} versions, deduplicated & encrypted`),
    card('In trash', fmtSize(u.trash_bytes), `${u.trash_files.toLocaleString()} files`),
    card('Devices', u.active_devices, 'signed in'));
  const parts = [h('h2', { class: 'title' }, 'Storage'), h('p', { class: 'sub' }, 'Your files live on your own server. Old versions share unchanged pieces, so history costs little space.'), cards];
  if (u.disk) {
    const used = u.disk.total - u.disk.free;
    parts.push(h('div', { class: 'card', style: 'margin-bottom:22px' }, h('div', { class: 'k' }, 'Server disk'),
      h('div', { class: 's', style: 'margin-top:6px' }, `${fmtSize(u.disk.free)} free of ${fmtSize(u.disk.total)}`),
      h('div', { class: 'meter' }, h('i', { style: `width:${Math.round(used / u.disk.total * 100)}%` }))));
  }
  parts.push(h('div', { style: 'display:flex;gap:8px;flex-wrap:wrap' },
    h('button', { class: 'btn', onclick: () => purge(30) }, 'Clear trash older than 30 days'),
    h('button', { class: 'btn danger', onclick: () => purge(0) }, 'Empty trash now')));
  return parts;
}
async function purge(days) {
  if (!(await confirmDialog(days ? 'Clear old trash?' : 'Empty trash?', days ? 'Items deleted more than 30 days ago will be erased for good.' : 'Everything in the trash will be erased for good. This cannot be undone.', 'Erase', true))) return;
  try { const r = await api('POST', `/trash/purge?older_than_days=${days}`); toast(`Erased ${r.purged_items} item(s).`); render(); } catch (e) { fail(e); }
}
async function viewSettings() {
  enableDrop(null);
  const { fields, check } = codeFields('New access code');
  const btn = h('button', { class: 'btn primary', type: 'submit' }, 'Change code');
  const form = h('form', { style: 'max-width:420px' }, ...fields, btn);
  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    const code = check(); if (!code) return;
    const done = busy(btn, 'Saving…');
    try { await changeCode(code); form.reset(); toast('Code changed. Use the new one on your other devices.'); } catch (err) { fail(err); } finally { done(); }
  });
  const code = (t) => h('pre', { style: 'background:var(--sunk);padding:12px 14px;border-radius:8px;overflow:auto;font:13px/1.6 var(--mono);margin:8px 0 0' }, t);
  const phone = h('div', { class: 'card', style: 'margin-bottom:16px' }, h('div', { class: 'k' }, 'Use on your phone (iPhone or Android)'),
    h('p', { class: 'sub', style: 'margin:6px 0 0' }, 'Checking…'));
  if (installOffer) phone.append(h('div', { style: 'margin-top:10px' },
    h('button', { class: 'btn primary install-btn', onclick: installApp }, 'Install OneSpace app on this device')));
  api('GET', '/lan').then(({ url, setup }) => {
    const p = phone.querySelector('p');
    if (!url) { p.textContent = 'Phone access is off. Open OneSpace from its Desktop icon (or run the installer again) to turn it on.'; return; }
    const here = location.origin === url;
    p.textContent = here ? (/Android/.test(navigator.userAgent) ? 'You are already using the phone address. Tip: Chrome menu ⋮ → Add to Home screen.' : 'You are already using the phone address. Tip: Share → Add to Home Screen.')
      : 'Your phone needs to be on the same Wi-Fi as this PC.';
    const copy = (t, label) => h('button', { class: 'btn', onclick: async () => { try { await navigator.clipboard.writeText(t); toast(label + ' copied'); } catch { toast(t); } } }, 'Copy ' + label.toLowerCase());
    if (!here && setup && !isIOS() && !/Android/i.test(navigator.userAgent)) phone.append(h('p', { class: 'sub', style: 'margin:12px 0 0' }, 'Scan with the phone camera: opens the OneSpace app, or installs it the first time:'),
      h('img', { src: '/connect/qr.svg', alt: 'QR code for ' + setup, width: 180, height: 180, style: 'display:block;margin:10px 0;border-radius:10px;background:#fff;padding:4px' }));
    if (!here && setup) phone.append(h('p', { class: 'sub', style: 'margin:12px 0 0' }, 'Or send it this link (WhatsApp is fine). Tapping it opens the OneSpace app, or installs it the first time:'),
      code(setup), h('div', { style: 'display:flex;gap:8px;margin-top:10px' }, copy(setup, 'Link')));
    if (!here) phone.append(h('p', { class: 'sub', style: 'margin:12px 0 0' }, 'Already set up? The app address is:'), code(url),
      h('div', { style: 'display:flex;gap:8px;margin-top:10px' }, copy(url, 'Address')));
  }).catch(() => phone.remove());
  const who = h('b', {}, '…');
  api('GET', '/auth/me').then((m) => { who.textContent = m.username || '—'; if (m.username) localStorage.setItem('onespace.user', m.username); }).catch(() => {});
  const rename = async () => {
    const name = await promptDialog('Change username', 'New username', who.textContent, 'Save');
    if (!name) return;
    try { const r = await api('PUT', '/account/username', { username: name.toLowerCase() }); who.textContent = r.username; localStorage.setItem('onespace.user', r.username); toast('Username changed. Use it the next time you sign in.'); } catch (err) { fail(err); }
  };
  const inviteOut = h('div');
  const invite = async () => {
    try {
      const r = await api('POST', '/account/invites');
      inviteOut.replaceChildren(h('p', { class: 'sub', style: 'margin:12px 0 0' }, 'Give this code to the person. On their phone or laptop they open OneSpace, choose Create account, and enter it. It works once, for 2 days.'),
        code(r.code), h('div', { style: 'display:flex;gap:8px;margin-top:10px' },
          h('button', { class: 'btn', onclick: async () => { try { await navigator.clipboard.writeText(r.code); toast('Invite code copied'); } catch { toast(r.code); } } }, 'Copy code')));
    } catch (err) { fail(err); }
  };
  return [h('h2', { class: 'title' }, 'Settings'),
    h('div', { class: 'card', style: 'margin:16px 0' }, h('div', { class: 'k' }, 'Your account'),
      h('p', { class: 'sub', style: 'margin:6px 0 0' }, 'Username: ', who, ' ', h('button', { class: 'linkish', onclick: rename }, 'Change')),
      h('p', { class: 'sub', style: 'margin:12px 0 0' }, 'Someone else wants their own private space on this OneSpace? Invite them. They get a separate account with their own files and code; they cannot see yours.'),
      h('div', { style: 'display:flex;gap:8px;margin-top:10px' }, h('button', { class: 'btn', onclick: invite }, 'Invite someone')), inviteOut),
    h('div', { class: 'card', style: 'margin:0 0 16px' }, h('div', { class: 'k' }, 'Access code'), h('p', { class: 'sub', style: 'margin-top:6px' }, 'The one code you use on every device. Devices already signed in stay signed in.'), form),
    phone,
    h('div', { class: 'card', style: 'margin-bottom:16px' }, h('div', { class: 'k' }, 'Sync a folder from a computer'),
      h('p', { class: 'sub', style: 'margin:6px 0 0' }, 'Run the desktop agent on each computer (see README):'),
      code(`python -m onespace_client login --server ${location.origin} --user ${localStorage.getItem('onespace.user') || 'yourname'}\npython -m onespace_client add "C:\\Users\\you\\Documents" --cloud Documents\npython -m onespace_client run`)),
    h('div', { style: 'display:flex;gap:8px' }, h('button', { class: 'btn danger', onclick: signOut }, 'Sign out of this browser'))];
}

// ======================================================================= boot
async function boot() {
  if (!window.isSecureContext || !crypto?.subtle) return screenInsecure();
  if ('serviceWorker' in navigator) navigator.serviceWorker.register('/sw.js').catch(() => {});
  try {
    const status = await setupStatus();
    if (!status.initialized) return screenSetup(status);
    if (!state.token) return screenLogin();
    await api('GET', '/auth/me');
    const mk = await recallKey();
    if (!mk) return signOut(false);
    await useMasterKey(mk);
    startApp();
  } catch (e) {
    if (['AUTHENTICATION_FAILED', 'DEVICE_REVOKED'].includes(e.code)) return; // login screen already shown
    authCard(h('h1', {}, 'Cannot reach OneSpace'), h('p', { class: 'lead' }, e.message),
      h('p', { class: 'hint' }, 'Is the PC on and OneSpace running? This page reconnects by itself.'),
      h('button', { class: 'btn primary', onclick: retry }, 'Try again'));
    // Reconnect on our own: when the device comes back online, and every few seconds meanwhile.
    clearTimeout(boot.timer); boot.timer = setTimeout(retry, 5000);
    window.addEventListener('online', retry, { once: true });
  }
}
// ---- install as an app: Chrome/Edge (Android, Windows) offer it via beforeinstallprompt; one tap installs.
let installOffer = null, installOffered = false;
const standalone = () => matchMedia('(display-mode: standalone)').matches || navigator.standalone === true;
async function installApp() {
  const offer = installOffer; if (!offer) return;
  installOffer = null; document.querySelectorAll('.install-btn').forEach((b) => b.remove());
  offer.prompt();
  try { const { outcome } = await offer.userChoice; if (outcome === 'accepted') toast('OneSpace is on your home screen.'); } catch { /* dismissed */ }
}
window.addEventListener('beforeinstallprompt', (e) => {
  e.preventDefault(); installOffer = e;
  if (!installOffered && !standalone() && /Android/.test(navigator.userAgent)) {
    installOffered = true;
    toast('Add OneSpace to your home screen as an app?', { action: { label: 'Install', run: installApp }, ms: 15000 });
  }
});
window.addEventListener('appinstalled', () => { installOffer = null; });
// Opened in a Chrome tab although the app is installed? Point the way back to the app.
if (!standalone() && /Android/.test(navigator.userAgent) && navigator.getInstalledRelatedApps) {
  navigator.getInstalledRelatedApps().then((apps) => { if (apps.length) toast('The OneSpace app is on your home screen. Open it from there next time.', { ms: 8000 }); }).catch(() => {});
}
function retry() { clearTimeout(boot.timer); window.removeEventListener('online', retry); boot(); }
boot();
