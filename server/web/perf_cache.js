'use strict';
const $ = id => document.getElementById(id);
const SVG_NS = 'http://www.w3.org/2000/svg';
const AUTHOR_KEY = 'coffee_notebook_author';
const GUEST_ID_KEY = 'coffee_notebook_client_id';
const MY_COMMENTS_KEY = 'coffee_notebook_my_comments';
const _SPACE_SCOPE = (location.pathname || '/').replace(/\/+$/, '') || '/';
const _IS_SUB_SPACE = location.pathname.includes('/s/');
const BOOT_CACHE_KEY = 'coffee_notebook_boot_v2:' + _SPACE_SCOPE;
const LEGACY_BOOT_KEY = 'coffee_notebook_boot_v1';
const DETAIL_LS_KEY = 'coffee_notebook_details_v1:' + _SPACE_SCOPE;
const IDB_NAME = 'coffee_notebook_cache_v1';
const IDB_STORE = 'details';
const RAM_DETAIL_MAX = 30;
const PERSIST_DETAIL_MAX = 12;
const SNAP_TTL_MS = 86400000 * 7;

let _pageUnloading = false;
let _syncFailStreak = 0;

function _isPageSuspending() {
  return Boolean(_pageUnloading || (typeof document !== 'undefined' && document.hidden));
}

function _formatNetworkError(error) {
  if (error && error.status && error.message) return String(error.message);
  if (error && error.name === 'TimeoutError') return '网络较慢，正在重试同步';
  return '网络暂时中断，稍后自动重试';
}

function element(tag, className, text) {
  const el = document.createElement(tag);
  if (className) el.className = className;
  if (text != null) el.textContent = text;
  return el;
}

const date = ms => new Date(ms).toLocaleString('zh-CN', {timeZone:'Asia/Shanghai',month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit',hour12:false});
const duration = ms => `${Math.floor(ms/60000)}:${String(Math.floor(ms/1000)%60).padStart(2,'0')}`;
const grams = cg => cg == null ? '—' : (cg/100).toFixed(1);

const detailIsPending = d => Boolean(d && (
  d.status === 'running' || d.ai_review?.status === 'pending' ||
  (d.comments || []).some(c => !c._optimistic && (c.ai_reply_status === 'pending' || c.guide_status === 'pending'))
));

function statusText(b) {
  if (b.status === 'running') return '计时中';
  if (b.status === 'interrupted') return '连接中断';
  if (b.trimmed) return '已截尾';
  return '已收好';
}

function formatAgo(age, online) {
  if (!Number.isFinite(age)) return '未连接';
  if (online) return `${Math.max(1, Math.ceil(age))}秒前`;
  if (age < 60) return `${Math.max(1, Math.floor(age))}秒前`;
  if (age < 3600) return `${Math.floor(age / 60)}分钟前`;
  if (age < 86400) return `${Math.floor(age / 3600)}小时前`;
  return `${Math.floor(age / 86400)}天前`;
}

function toast(message) {
  $('toast').textContent = message;
  $('toast').hidden = false;
  clearTimeout(toast.timeout);
  toast.timeout = setTimeout(() => { $('toast').hidden = true; }, 3200);
}

function svgIcon(kind, bold) {
  const s = document.createElementNS(SVG_NS, 'svg');
  s.setAttribute('viewBox', '0 0 24 24');
  s.setAttribute('aria-hidden', 'true');
  s.setAttribute('class', 'ic' + (bold ? ' ic-bold' : ''));
  const paths = {
    heart: ['M12 20.4l-1.3-1.2C5.4 14.4 2 11.3 2 7.5 2 4.5 4.4 2.2 7.3 2.2c1.7 0 3.4.8 4.7 2.2 1.3-1.4 3-2.2 4.7-2.2 2.9 0 5.3 2.3 5.3 5.3 0 3.8-3.4 6.9-8.7 11.7L12 20.4z'],
    comment: ['M21 11.5a8.4 8.4 0 0 1-.9 3.8 8.5 8.5 0 0 1-7.6 4.7 8.4 8.4 0 0 1-3.8-.9L3 21l1.9-5.7a8.4 8.4 0 0 1-.9-3.8 8.5 8.5 0 0 1 4.7-7.6 8.4 8.4 0 0 1 3.8-.9h.5a8.5 8.5 0 0 1 8 8v.5z'],
    camera: ['M23 19a2 2 0 0 1-2 2H3a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h4l2-3h6l2 3h4a2 2 0 0 1 2 2z', 'M12 9a4 4 0 1 0 0 8 4 4 0 0 0 0-8z'],
    spark: ['M12 3l1.9 5.3L19 10.2l-5.1 1.9L12 17.4l-1.9-5.3L5 10.2l5.1-1.9L12 3z'],
    brush: ['M18.37 2.63L14 7l-1.59-1.59a2 2 0 0 0-2.82 0L8 7l9 9 1.59-1.59a2 2 0 0 0 0-2.82L17 10l4.37-4.37a2.12 2.12 0 1 0-3-3Z', 'M9 8c-2 3-4 3.5-7 4l8 10c2-1 6-5 6-7'],
    check: ['M20 6L9 17l-5-5'],
    send: ['M22 2L11 13', 'M22 2l-7 20-4-9-9-4 20-7z'],
    trash: ['M3 6h18', 'M8 6V4h8v2', 'M19 6l-1 14H6L5 6', 'M10 11v6', 'M14 11v6'],
  }[kind] || [];
  for (const d of paths) {
    const p = document.createElementNS(SVG_NS, 'path');
    p.setAttribute('d', d);
    s.append(p);
  }
  return s;
}

function setPlayIcon(isPlaying) {
  const icon = $('play-icon');
  icon.replaceChildren();
  if (isPlaying) {
    for (const x of [6, 14]) {
      const r = document.createElementNS(SVG_NS, 'rect');
      r.setAttribute('x', String(x)); r.setAttribute('y', '4');
      r.setAttribute('width', '4'); r.setAttribute('height', '16');
      icon.append(r);
    }
  } else {
    const poly = document.createElementNS(SVG_NS, 'polygon');
    poly.setAttribute('points', '6 4 20 12 6 20 6 4');
    icon.append(poly);
  }
}

function resolveBeanForBrew(brew) {
  if (!brew) return null;
  if (brew.bean_id) {
    const found = beanList.find(b => b.id === brew.bean_id);
    if (found) return found;
  }
  return brew.bean_card || null;
}

function normalizeDetail(d) {
  if (!d) return d;
  if (d.points_packed && !d.points) {
    d.points = d.points_packed.map(p => ({t: p[0], w: p[1], f: p[2], gap: Boolean(p[3])}));
  }
  if (!d.bean_card && d.bean_id) {
    const b = beanList.find(x => x.id === d.bean_id);
    if (b) d.bean_card = b;
  }
  return d;
}

function applyReturnedVersions(v) {
  if (!v || typeof v !== 'object') return;
  if (v.brews) lastVersions.brews = v.brews;
  if (v.beans) lastVersions.beans = v.beans;
  if (v.latte) lastVersions.latte = v.latte;
  if (lastStatus && lastStatus.versions) lastStatus.versions = {...lastStatus.versions, ...lastVersions};
}

function persistCurrentSnapshot() {
  if (!lastStatus) return;
  scheduleBootSnapshotSave(() => ({
    status: lastStatus,
    brews,
    beans: beanList,
    latte_arts: typeof latteList !== 'undefined' ? latteList : [],
    detail: current && !current._partial ? current : null,
    advisor: cachedAdvisor,
  }));
}

const detailCache = new Map();
const _inflightDetail = new Map();
const _warmedImages = new Set();
const flowCache = new WeakMap();
let _idbPromise = null;
let _saveBootTimer = 0;
let pollTimer = 0, pollDelayMs = 25000, pollAbort = null, lastPollAt = 0, pollStartedAt = 0;
let syncSupported = true, busy = false, inflightMutations = 0;

function brewSummarySig(b) {
  if (!b) return '';
  if (b.ver) return String(b.ver);
  return [
    b.last_received_ms || 0,
    b.comment_count || 0,
    b.liked ? 1 : 0,
    b.ai_status || b.ai_review?.status || '',
    b.ai_review?.updated_ms || 0,
    b.bean_id || 0,
    b.bean || '',
    b.dose_g ?? '',
    b.temp_c ?? '',
    b.taste_feedback || '',
    b.status || '',
  ].join(':');
}

function lruSetDetail(id, data) {
  if (!id || !data) return;
  const key = Number(id);
  if (detailCache.has(key)) detailCache.delete(key);
  detailCache.set(key, data);
  while (detailCache.size > RAM_DETAIL_MAX) {
    detailCache.delete(detailCache.keys().next().value);
  }
}

function lruGetDetail(id) {
  const key = Number(id);
  if (!detailCache.has(key)) return null;
  const val = detailCache.get(key);
  detailCache.delete(key);
  detailCache.set(key, val);
  return val;
}

function _openDetailDb() {
  if (_idbPromise) return _idbPromise;
  if (typeof indexedDB === 'undefined') {
    _idbPromise = Promise.resolve(null);
    return _idbPromise;
  }
  _idbPromise = new Promise(resolve => {
    try {
      const req = indexedDB.open(IDB_NAME, 1);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(IDB_STORE)) {
          db.createObjectStore(IDB_STORE, {keyPath: 'id'});
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
  return _idbPromise;
}

function _stripDetailForPersist(d) {
  if (!d) return null;
  const copy = {...d};
  if (copy.points_packed && copy.points) delete copy.points;
  delete copy.bean_card;
  return copy;
}

async function persistDetailEntry(d) {
  if (!d || !d.id) return;
  const compact = _stripDetailForPersist(d);
  const rec = {id: Number(d.id), saved_ms: Date.now(), ver: brewSummarySig(d), data: compact};
  const db = await _openDetailDb();
  if (db) {
    try {
      await new Promise(resolve => {
        const tx = db.transaction(IDB_STORE, 'readwrite');
        const st = tx.objectStore(IDB_STORE);
        st.put(rec);
        const allReq = st.getAll();
        allReq.onsuccess = () => {
          const rows = (allReq.result || []).sort((a, b) => (b.saved_ms || 0) - (a.saved_ms || 0));
          for (let i = PERSIST_DETAIL_MAX; i < rows.length; i++) st.delete(rows[i].id);
        };
        tx.oncomplete = () => resolve();
        tx.onerror = () => resolve();
      });
      return;
    } catch {}
  }
  try {
    const raw = localStorage.getItem(DETAIL_LS_KEY);
    const map = raw ? JSON.parse(raw) : {};
    map[String(rec.id)] = rec;
    const entries = Object.values(map).sort((a, b) => (b.saved_ms || 0) - (a.saved_ms || 0)).slice(0, 6);
    const next = {};
    for (const e of entries) next[String(e.id)] = e;
    localStorage.setItem(DETAIL_LS_KEY, JSON.stringify(next));
  } catch {}
}

async function readPersistedDetail(id) {
  const key = Number(id);
  if (!key) return null;
  const db = await _openDetailDb();
  if (db) {
    try {
      const rec = await new Promise(resolve => {
        const tx = db.transaction(IDB_STORE, 'readonly');
        const req = tx.objectStore(IDB_STORE).get(key);
        req.onsuccess = () => resolve(req.result || null);
        req.onerror = () => resolve(null);
      });
      if (rec && rec.data && (Date.now() - (rec.saved_ms || 0)) <= SNAP_TTL_MS) return rec.data;
    } catch {}
  }
  try {
    const raw = localStorage.getItem(DETAIL_LS_KEY);
    if (!raw) return null;
    const map = JSON.parse(raw);
    const rec = map && map[String(key)];
    if (rec && rec.data && (Date.now() - (rec.saved_ms || 0)) <= SNAP_TTL_MS) return rec.data;
  } catch {}
  return null;
}

async function deletePersistedDetail(id) {
  const key = Number(id);
  const db = await _openDetailDb();
  if (db) {
    try {
      const tx = db.transaction(IDB_STORE, 'readwrite');
      tx.objectStore(IDB_STORE).delete(key);
    } catch {}
  }
  try {
    const raw = localStorage.getItem(DETAIL_LS_KEY);
    if (!raw) return;
    const map = JSON.parse(raw);
    if (map && map[String(key)]) {
      delete map[String(key)];
      localStorage.setItem(DETAIL_LS_KEY, JSON.stringify(map));
    }
  } catch {}
}

function saveBootSnapshotNow(snap) {
  if (!snap || !snap.status) return;
  try {
    const payload = {
      saved_ms: Date.now(),
      status: snap.status,
      brews: snap.brews || [],
      beans: snap.beans || [],
      latte_arts: snap.latte_arts || [],
      detail: _stripDetailForPersist(snap.detail || null),
      advisor: snap.advisor || null,
    };
    localStorage.setItem(BOOT_CACHE_KEY, JSON.stringify(payload));
    try { localStorage.removeItem(LEGACY_BOOT_KEY); } catch {}
  } catch {}
  if (snap.detail && snap.detail.id) persistDetailEntry(snap.detail);
}

function scheduleBootSnapshotSave(getter) {
  clearTimeout(_saveBootTimer);
  _saveBootTimer = setTimeout(() => {
    try { saveBootSnapshotNow(getter()); } catch {}
  }, 120);
}

function readBootSnapshot(targetBrewId) {
  try {
    const raw = localStorage.getItem(BOOT_CACHE_KEY) || (!_IS_SUB_SPACE ? localStorage.getItem(LEGACY_BOOT_KEY) : null);
    if (!raw) return null;
    const snap = JSON.parse(raw);
    if (!snap || !snap.status || (Date.now() - (snap.saved_ms || 0)) > SNAP_TTL_MS) return null;
    if (targetBrewId && snap.detail?.id !== targetBrewId) {
      return {...snap, detail: null};
    }
    return snap;
  } catch {
    return null;
  }
}

function reconcileBrewCache(nextBrews) {
  if (!Array.isArray(nextBrews)) return;
  const byId = new Map();
  for (const b of nextBrews) byId.set(Number(b.id), b);
  for (const [id, cached] of [...detailCache.entries()]) {
    const fresh = byId.get(id);
    if (!fresh) {
      detailCache.delete(id);
      deletePersistedDetail(id);
      continue;
    }
    if (fresh.status === 'running' || fresh.ai_status === 'pending') {
      detailCache.delete(id);
      continue;
    }
    const oldSig = cached.ver ? String(cached.ver) : brewSummarySig(cached);
    const newSig = fresh.ver ? String(fresh.ver) : brewSummarySig(fresh);
    if (oldSig !== newSig) {
      detailCache.delete(id);
    }
  }
}

function cacheDetail(d, persist = true) {
  if (!d || !d.id) return d;
  lruSetDetail(d.id, d);
  if (persist) persistDetailEntry(d);
  return d;
}

function dedupFetchDetail(id, fetcher) {
  const key = Number(id);
  if (_inflightDetail.has(key)) return _inflightDetail.get(key);
  const p = Promise.resolve().then(() => fetcher(key)).finally(() => {
    _inflightDetail.delete(key);
  });
  _inflightDetail.set(key, p);
  return p;
}

function warmImageUrl(url) {
  if (!url || _warmedImages.has(url)) return;
  if (_warmedImages.size >= 40) _warmedImages.delete(_warmedImages.keys().next().value);
  _warmedImages.add(url);
  const im = new Image();
  im.decoding = 'async';
  im.src = url;
  if (typeof im.decode === 'function') im.decode().catch(() => {});
}

let _batchSupported = true;
async function prefetchBrewsBatch(ids, apiFn, normalizeFn, isPendingFn) {
  const clean = [...new Set(ids.map(Number).filter(id => id > 0 && !detailCache.has(id) && !_inflightDetail.has(id)))].slice(0, 8);
  if (!clean.length) return;
  if (_batchSupported) {
    try {
      const res = await apiFn(`/api/brews/batch?ids=${clean.join(',')}&compact=1&no_bean_card=1`);
      const map = (res && (res.items || res.details)) || null;
      if (map && typeof map === 'object') {
        for (const raw of Object.values(map)) {
          if (!raw || !raw.id) continue;
          const norm = normalizeFn(raw);
          if (!isPendingFn(norm)) cacheDetail(norm, true);
        }
        return;
      }
    } catch (err) {
      if (err && err.status === 404) _batchSupported = false;
      else return;
    }
  }
  for (const id of clean.slice(0, 4)) {
    if (detailCache.has(id) || _inflightDetail.has(id)) continue;
    dedupFetchDetail(id, bid => apiFn(`/api/brews/${bid}?compact=1&no_bean_card=1`).then(d => {
      const norm = normalizeFn(d);
      if (!isPendingFn(norm)) cacheDetail(norm, true);
      return norm;
    })).catch(() => {});
  }
}

function runWhenIdle(fn, timeoutMs = 1200) {
  if (typeof requestIdleCallback === 'function') {
    return requestIdleCallback(() => fn(), {timeout: timeoutMs});
  }
  return setTimeout(fn, Math.min(400, timeoutMs));
}

function purgeAuthCaches() {
  detailCache.clear();
  try { localStorage.removeItem(BOOT_CACHE_KEY); } catch {}
  try { localStorage.removeItem(LEGACY_BOOT_KEY); } catch {}
  try { localStorage.removeItem(DETAIL_LS_KEY); } catch {}
  _openDetailDb().then(db => {
    if (!db) return;
    try { db.transaction(IDB_STORE, 'readwrite').objectStore(IDB_STORE).clear(); } catch {}
  }).catch(() => {});
  if (navigator.serviceWorker && navigator.serviceWorker.controller) {
    try { navigator.serviceWorker.controller.postMessage({type: 'PURGE_SHELL'}); } catch {}
  }
  if (typeof caches !== 'undefined') {
    caches.keys().then(names => Promise.all(
      names.filter(n => n.startsWith('coffee-shell-') || n === 'coffee-media-v1').map(n => caches.delete(n))
    )).catch(() => {});
  }
}

function registerAppServiceWorker() {
  if (!('serviceWorker' in navigator) || _IS_SUB_SPACE) return;
  if (location.protocol !== 'https:' && location.hostname !== 'localhost' && location.hostname !== '127.0.0.1') return;
  const doReg = () => {
    navigator.serviceWorker.register('./sw.js', {scope: './'}).catch(() => {});
  };
  if (document.readyState === 'complete') runWhenIdle(doReg, 1500);
  else window.addEventListener('load', () => runWhenIdle(doReg, 1500), {once: true});
}

function abortActivePoll() {
  if (pollAbort) {
    try { pollAbort.abort(); } catch {}
    pollAbort = null;
  }
  busy = false;
  pollStartedAt = 0;
}

function beginMutation() {
  inflightMutations++;
  clearTimeout(pollTimer);
  abortActivePoll();
}

function endMutation(delayOverride) {
  inflightMutations = Math.max(0, inflightMutations - 1);
  if (inflightMutations === 0) schedulePoll(delayOverride);
}

const SPACE_OWNER_TOKENS_KEY = 'coffee_space_owner_tokens_v1';

function _readSpaceOwnerTokens() {
  try {
    const obj = JSON.parse(localStorage.getItem(SPACE_OWNER_TOKENS_KEY) || '{}');
    return (obj && typeof obj === 'object' && !Array.isArray(obj)) ? obj : {};
  } catch { return {}; }
}

function saveSpaceOwnerToken(spaceId, token) {
  if (spaceId == null || !token) return;
  try {
    const map = _readSpaceOwnerTokens();
    map[String(spaceId)] = String(token);
    localStorage.setItem(SPACE_OWNER_TOKENS_KEY, JSON.stringify(map));
  } catch {}
}

function clearSpaceOwnerToken(spaceId) {
  if (spaceId == null) return;
  try {
    const map = _readSpaceOwnerTokens();
    delete map[String(spaceId)];
    localStorage.setItem(SPACE_OWNER_TOKENS_KEY, JSON.stringify(map));
  } catch {}
}

function hasSpaceOwnerToken(spaceId) {
  if (spaceId == null) return false;
  return Boolean(_readSpaceOwnerTokens()[String(spaceId)]);
}

function getSpaceOwnerHeader() {
  const vals = Object.values(_readSpaceOwnerTokens()).filter(v => typeof v === 'string' && v.includes(':'));
  return vals.slice(-6).join(',');
}

async function api(path, body, opts = {}) {
  const isGet = body === undefined;
  const headers = {};
  if (guestInfo.client_id) headers['X-Guest-Id'] = guestInfo.client_id;
  const ownerHdr = getSpaceOwnerHeader();
  if (ownerHdr) headers['X-Space-Owner'] = ownerHdr;
  const options = isGet ? {headers} : {
    method: 'POST',
    headers: {...headers, 'Content-Type': 'application/json', 'X-Notebook': '1'},
    body: JSON.stringify(body),
  };
  const timeoutMs = opts.timeoutMs || ((path.includes('/advisor') || path.includes('/share-card')) ? 60000 : 25000);
  const ctrl = new AbortController();
  const tid = setTimeout(() => ctrl.abort(new DOMException('Timeout', 'TimeoutError')), timeoutMs);
  const onExtAbort = () => ctrl.abort(opts.signal.reason);
  if (opts.signal) {
    if (opts.signal.aborted) { clearTimeout(tid); throw new DOMException('Aborted', 'AbortError'); }
    opts.signal.addEventListener('abort', onExtAbort, {once: true});
  }
  try {
    const cacheMode = (!isGet || opts.noStore) ? 'no-store' : 'no-cache';
    const response = await fetch('.' + path, {...options, cache: cacheMode, signal: ctrl.signal});
    if (response.status === 304) return {unchanged: true, _notModified: true};
    let data = null;
    const rawText = await response.text();
    if (rawText) {
      try {
        data = JSON.parse(rawText);
      } catch {
        data = null;
      }
    }
    if (!response.ok) {
      if (response.status === 401 && path !== '/api/login') { purgeAuthCaches(); showLogin(); }
      const msg = (data && typeof data === 'object' && data.error)
        ? String(data.error)
        : (response.status >= 500 ? '服务暂时开小差，请稍后重试' : '请求失败，请检查输入后重试');
      const err = new Error(msg);
      err.status = response.status;
      if (response.status !== 401 && !path.startsWith('/api/client-error') && !path.startsWith('/api/event')) {
        reportClientError('api_err', `${response.status} ${String(path).split('?')[0]}: ${msg}`, _bundleVersionTag());
      }
      throw err;
    }
    if (data === null) {
      const err = new Error('服务返回格式异常，请稍后重试');
      err.status = response.status;
      reportClientError('api_err', `non_json ${response.status} ${String(path).split('?')[0]}`, _bundleVersionTag());
      throw err;
    }
    return data;
  } catch (err) {
    if (
      err && err.name !== 'AbortError' && !err.status &&
      !opts.suppressNetworkReport && !_isPageSuspending() &&
      !path.startsWith('/api/client-error') && !path.startsWith('/api/event')
    ) {
      const kind = err.name === 'TimeoutError' ? 'api_timeout' : 'network_error';
      reportClientError(kind, `${err.name || 'Error'} ${String(path).split('?')[0]}: ${err.message || ''}`, _bundleVersionTag());
    }
    throw err;
  } finally {
    clearTimeout(tid);
    if (opts.signal) opts.signal.removeEventListener('abort', onExtAbort);
  }
}

function prefetchBrew(id) {
  const bid = Number(id);
  if (!bid || detailCache.has(bid)) return;
  dedupFetchDetail(bid, k => api(`/api/brews/${k}?compact=1&no_bean_card=1`).then(d => {
    const norm = normalizeDetail(d);
    if (!detailIsPending(norm)) cacheDetail(norm, true);
    else lruSetDetail(norm.id, norm);
    return norm;
  })).catch(() => {});
}

function scheduleIdleBrewPrefetch() {
  const vis = visibleBrews();
  const ids = vis.map(b => b.id).filter(id => id !== current?.id && !detailCache.has(id)).slice(0, 5);
  if (!ids.length) return;
  runWhenIdle(() => { prefetchBrewsBatch(ids, api, normalizeDetail, detailIsPending); }, 1500);
}

function readInlineBootData() {
  const el = $('boot-data');
  if (!el) return null;
  try {
    const parsed = JSON.parse(el.textContent || '');
    el.remove();
    return (parsed && parsed.status) ? parsed : null;
  } catch {
    el.remove();
    return null;
  }
}

function isLiveMode() {
  if (!lastStatus) return detailIsPending(current);
  const last = lastStatus.latest;
  const age = last ? Math.max(0, (lastStatus.now_ms - last.received_ms) / 1000) : Infinity;
  return Boolean(age < 20 || lastStatus.running_brew_id || lastStatus.pending_ai || detailIsPending(current));
}

function schedulePoll(delayOverride) {
  clearTimeout(pollTimer);
  if (document.hidden || $('app').hidden || inflightMutations > 0) return;
  if (busy && pollStartedAt > 0 && (Date.now() - pollStartedAt) > 28000) {
    abortActivePoll();
    busy = false;
    pollStartedAt = 0;
  }
  const delay = delayOverride != null ? delayOverride : (isLiveMode() ? 400 : pollDelayMs);
  pollTimer = setTimeout(() => syncState({wait: isLiveMode() ? 10 : 0}), delay);
}

function wakeAndSync({forceAbort = false} = {}) {
  if (document.hidden || $('app').hidden) return;
  const stuck = busy && pollStartedAt > 0 && (Date.now() - pollStartedAt) > 12000;
  if (forceAbort || stuck) {
    abortActivePoll();
    busy = false;
    pollStartedAt = 0;
  }
  clearTimeout(pollTimer);
  syncState({wait: 0});
}

function finishInitialDeepLink() {
  if (pendingScrollTasting && current && (!initialBrewId || current.id === initialBrewId)) {
    pendingScrollTasting = false;
    if (typeof applyBrewRole === 'function') applyBrewRole('taster', false);
    requestAnimationFrame(() => {
      const ts = $('tasting-section');
      if (ts) ts.scrollIntoView({behavior: 'smooth', block: 'start'});
    });
    toast('已进入品鉴页，选风味色、打五维或写下口感吧');
  }
  initialBrewId = null;
}

function applyBootstrapData(data, isFresh) {
  $('app').hidden = false;
  if ($('boot-skeleton')) $('boot-skeleton').hidden = true;
  brews = data.brews || [];
  beanList = data.beans || [];
  if (Array.isArray(data.latte_arts) && typeof latteList !== 'undefined') {
    latteList = data.latte_arts;
    if (typeof markLatteDirty === 'function') markLatteDirty();
  }
  cachedAdvisor = data.advisor || null;
  if (typeof markBeansDirty === 'function') markBeansDirty();
  if (data.status?.versions) lastVersions = {...data.status.versions};
  const staleOffsetMs = isFresh ? 0 : Math.max(0, Date.now() - (data.saved_ms || 0));
  renderStatus(data.status, staleOffsetMs);
  if (data.detail) {
    const d = normalizeDetail(data.detail);
    if (isFresh && !detailIsPending(d)) cacheDetail(d, true);
    else if (isFresh) lruSetDetail(d.id, d);
    setDetail(d, true);
  }
  renderList();
  if (view === 'beans') renderBeans();
  if (view === 'latte' && typeof renderLatteWall === 'function') renderLatteWall();
  if (isFresh) {
    saveBootSnapshotNow({status: data.status, brews, beans: beanList, latte_arts: typeof latteList !== 'undefined' ? latteList : [], detail: current, advisor: cachedAdvisor});
    finishInitialDeepLink();
    $('network-error').hidden = true;
    scheduleIdleBrewPrefetch();
  }
}

async function bootstrapLoad() {
  if (busy) return;
  busy = true;
  try {
    const inline = readInlineBootData();
    if (inline && (!initialBrewId || inline.detail?.id === initialBrewId)) {
      const savedCid = (() => { try { return (localStorage.getItem(GUEST_ID_KEY) || '').trim(); } catch { return ''; } })();
      const inlineCid = inline.status?.guest?.client_id || '';
      const spId = inline.status?.space?.id;
      const cookieDropped = Boolean(
        (savedCid && inlineCid && savedCid !== inlineCid)
        || (spId != null && !inline.status?.space?.is_owner && hasSpaceOwnerToken(spId))
      );
      if (cookieDropped && savedCid && inline.status?.guest) {
        // Keep persisted localStorage client_id so SSR cookie drop cannot wipe owner identity
        inline.status.guest = {...inline.status.guest, client_id: savedCid};
      }
      applyBootstrapData(inline, true);
      registerAppServiceWorker();
      if (cookieDropped) {
        busy = false;
        await syncState({wait: 0, initial: true});
      }
      return;
    }
    const snap = readBootSnapshot(initialBrewId);
    if (snap) {
      applyBootstrapData(snap, false);
      if (initialBrewId && !snap.detail) {
        const stored = await readPersistedDetail(initialBrewId);
        if (stored && !detailIsPending(stored)) {
          const norm = normalizeDetail(stored);
          lruSetDetail(norm.id, norm);
          setDetail(norm, true);
          renderList();
        } else {
          const summary = brews.find(b => b.id === initialBrewId);
          if (summary) paintBrewSummaryPlaceholder(summary);
        }
      }
      busy = false;
      registerAppServiceWorker();
      await syncState({wait: 0, initial: true});
      return;
    }
    const bootUrl = initialBrewId ? `/api/bootstrap?brew=${initialBrewId}` : '/api/bootstrap';
    const data = await api(bootUrl);
    applyBootstrapData(data, true);
    registerAppServiceWorker();
  } catch (error) {
    if ($('boot-skeleton')) $('boot-skeleton').hidden = true;
    if ((error && error.name === 'AbortError') || _isPageSuspending()) return;
    if ($('app').hidden) { showLogin(); $('login-error').textContent = _formatNetworkError(error); }
    else { $('network-error').textContent = _formatNetworkError(error); $('network-error').hidden = false; }
  } finally {
    busy = false;
    schedulePoll();
  }
}

async function legacyPollStatus() {
  const st = await api('/api/status');
  renderStatus(st);
  const v = st.versions || {};
  const brewsChanged = v.brews !== lastVersions.brews;
  const beansChanged = v.beans !== lastVersions.beans;
  const prevTopId = brews.reduce((m, b) => Math.max(m, b.id || 0), 0);
  const jobs = [];
  if (brewsChanged) jobs.push(api('/api/brews').then(list => { reconcileBrewCache(list); brews = list; }));
  if (beansChanged) {
    jobs.push(api('/api/beans').then(list => { beanList = list; if (typeof markBeansDirty === 'function') markBeansDirty(); }));
    jobs.push(api('/api/beans/advisor').then(adv => { if (adv && adv.pick_today) { cachedAdvisor = adv; if (typeof markBeansDirty === 'function') markBeansDirty(); } }).catch(() => {}));
  }
  const needDetail = current && !playing && (brewsChanged || detailIsPending(current) || st.running_brew_id === current.id);
  if (needDetail) {
    jobs.push(api(`/api/brews/${current.id}?compact=1&no_bean_card=1`).then(d => {
      const norm = normalizeDetail(d);
      if (!detailIsPending(norm)) cacheDetail(norm, true);
      else lruSetDetail(norm.id, norm);
      setDetail(norm, false);
    }));
  }
  if (jobs.length) {
    await Promise.all(jobs);
    lastVersions = {...v};
    renderList();
    if (view === 'beans') renderBeans();
    if (!dirty) renderBeanSelect(current?.bean_id, current?.bean);
    const newest = brews.find(b => !b.practice || b.status === 'running');
    if (brewsChanged && newest && prevTopId > 0 && newest.id > prevTopId && !dirty && !playing) {
      await selectBrew(newest.id);
      toast(newest.status === 'running' ? '正在实时记录新冲煮' : '新冲煮已入库');
    } else if (!current && visibleBrews().length) {
      await selectBrew(visibleBrews()[0].id);
    }
    persistCurrentSnapshot();
  }
}

async function syncState({wait = 0, force = false, initial = false} = {}) {
  if (document.hidden || $('app').hidden) { schedulePoll(); return; }
  if (inflightMutations > 0 && !force) return;
  if (busy && !force) {
    if (pollStartedAt > 0 && (Date.now() - pollStartedAt) > 28000) {
      abortActivePoll();
      busy = false;
      pollStartedAt = 0;
    } else {
      schedulePoll();
      return;
    }
  }
  abortActivePoll();
  busy = true;
  const ctrl = new AbortController();
  pollAbort = ctrl;
  const startedAt = Date.now();
  pollStartedAt = startedAt;
  let nextDelay = null;
  try {
    if (!syncSupported) {
      await legacyPollStatus();
      _syncFailStreak = 0;
      $('network-error').hidden = true;
      lastPollAt = Date.now();
      return;
    }
    const targetBrewId = (initial && initialBrewId) ? initialBrewId : (current?.id || 0);
    const curVer = (!force && current && !current._partial && current.id === targetBrewId) ? brewSummarySig(current) : '';
    const useWait = (!force && !initial && wait > 0) ? Math.min(12, Math.round(wait)) : 0;
    const qs = new URLSearchParams();
    qs.set('brews_v', force ? '' : (lastVersions.brews || ''));
    qs.set('beans_v', force ? '' : (lastVersions.beans || ''));
    qs.set('latte_v', force ? '0' : (lastVersions.latte || '0'));
    if (targetBrewId) qs.set('brew', String(targetBrewId));
    if (curVer) qs.set('detail_v', curVer);
    qs.set('wait', String(useWait));
    qs.set('no_bean_card', '1');

    let res;
    try {
      res = await api(`/api/sync?${qs.toString()}`, undefined, {
        signal: ctrl.signal,
        noStore: true,
        suppressNetworkReport: true,
        timeoutMs: useWait > 0 ? (useWait * 1000 + 12000) : 25000,
      });
    } catch (err) {
      if (err && err.status === 404) {
        syncSupported = false;
        await legacyPollStatus();
        _syncFailStreak = 0;
        $('network-error').hidden = true;
        lastPollAt = Date.now();
        return;
      }
      throw err;
    }

    lastPollAt = Date.now();
    _syncFailStreak = 0;
    if (inflightMutations > 0 && !force) return;
    if (res && res._notModified) {
      $('network-error').hidden = true;
      if (initial) { finishInitialDeepLink(); scheduleIdleBrewPrefetch(); }
      return;
    }
    if (res.status) renderStatus(res.status);
    applyReturnedVersions(res.versions || res.status?.versions);

    const prevTopId = brews.reduce((m, b) => Math.max(m, b.id || 0), 0);
    let brewsChanged = false, beansChanged = false, latteChanged = false, detailChanged = false;
    if (Array.isArray(res.brews)) {
      reconcileBrewCache(res.brews);
      brews = res.brews;
      brewsChanged = true;
    }
    if (Array.isArray(res.beans)) {
      beanList = res.beans;
      beansChanged = true;
      if (typeof markBeansDirty === 'function') markBeansDirty();
    }
    if (Array.isArray(res.latte_arts) && typeof latteList !== 'undefined') {
      latteList = res.latte_arts;
      latteChanged = true;
      if (typeof markLatteDirty === 'function') markLatteDirty();
    }
    if (res.advisor && res.advisor.pick_today) {
      cachedAdvisor = res.advisor;
      beansChanged = true;
      if (typeof markBeansDirty === 'function') markBeansDirty();
    }
    if (res.detail) {
      const norm = normalizeDetail(res.detail);
      if (!detailIsPending(norm)) cacheDetail(norm, true);
      else lruSetDetail(norm.id, norm);
      if (!playing && (!current || current.id === norm.id || (initial && initialBrewId === norm.id))) {
        setDetail(norm, !current || current.id !== norm.id || Boolean(current._partial));
        detailChanged = true;
      }
    }
    if (brewsChanged || detailChanged) renderList();
    if (latteChanged && view === 'latte' && typeof renderLatteWall === 'function') renderLatteWall();
    if (beansChanged) {
      if (view === 'beans') renderBeans();
      if (!dirty && current) renderBeanSelect(current.bean_id, current.bean);
      if (current && current.bean_id) {
        const freshBean = beanList.find(b => b.id === current.bean_id);
        if (freshBean) current.bean_card = freshBean;
      }
    }
    const newest = brews.find(b => !b.practice || b.status === 'running');
    const lockedDeepLink = Boolean(initial && initialBrewId);
    if (brewsChanged && !lockedDeepLink && newest && prevTopId > 0 && newest.id > prevTopId && !dirty && !playing) {
      await selectBrew(newest.id);
      toast(newest.status === 'running' ? '正在实时记录新冲煮' : '新冲煮已入库');
    } else if (!current && visibleBrews().length) {
      await selectBrew(visibleBrews()[0].id);
    }
    if (initial) { finishInitialDeepLink(); scheduleIdleBrewPrefetch(); }
    if (brewsChanged || beansChanged || latteChanged || detailChanged || initial) persistCurrentSnapshot();
    $('network-error').hidden = true;
    if (useWait > 0 && res.unchanged && (Date.now() - startedAt) < 1200) nextDelay = 2500;
  } catch (error) {
    if ((error && error.name === 'AbortError') || _isPageSuspending()) return;
    _syncFailStreak += 1;
    if (!error?.status && _syncFailStreak === 1) {
      nextDelay = 1800;
      return;
    }
    if (!error?.status && _syncFailStreak === 2) {
      const kind = error?.name === 'TimeoutError' ? 'api_timeout' : 'network_error';
      reportClientError(kind, `${error?.name || 'Error'} /api/sync: ${error?.message || ''}`, _bundleVersionTag());
    }
    $('network-error').textContent = _formatNetworkError(error);
    $('network-error').hidden = false;
    nextDelay = Math.max(4000, pollDelayMs);
  } finally {
    if (pollAbort === ctrl) {
      pollAbort = null;
      pollStartedAt = 0;
      busy = false;
      schedulePoll(nextDelay);
    }
  }
}

async function forceRefresh() {
  await syncState({wait: 0, force: true});
}

let _clientErrSent = 0;
const _clientErrSeen = new Set();
let _cachedBundleVer = null;
function _bundleVersionTag() {
  if (_cachedBundleVer !== null) return _cachedBundleVer;
  try {
    const s = document.querySelector('script[src*="bundle.js"]');
    const m = s && /[?&]v=([a-z0-9]+)/i.exec(s.getAttribute('src') || '');
    _cachedBundleVer = m ? `v=${m[1]}` : '';
  } catch {
    _cachedBundleVer = '';
  }
  return _cachedBundleVer;
}
function _sanitizeErrPath(raw) {
  return String(raw || '/')
    .replace(/\/s\/[a-z0-9][a-z0-9-]{0,30}(?=\/|$)/gi, '/s/[bar]')
    .slice(0, 80);
}
function _telemetryHeaders() {
  const hdrs = {'Content-Type': 'application/json', 'X-Notebook': '1'};
  let cid = (typeof guestInfo !== 'undefined' && guestInfo && guestInfo.client_id) ? String(guestInfo.client_id) : '';
  if (!cid) {
    try { cid = (localStorage.getItem(GUEST_ID_KEY) || '').trim(); } catch {}
  }
  if (cid) hdrs['X-Guest-Id'] = cid;
  return hdrs;
}
function reportClientError(kind, message, source = '') {
  try {
    if (_clientErrSent >= 8) return;
    const msg = String(message || '')
      .replace(/\/s\/[a-z0-9][a-z0-9-]{0,30}(?=\/|$)/gi, '/s/[bar]')
      .replace(/\s+/g, ' ').trim().slice(0, 240);
    if (!msg || /AbortError|ResizeObserver loop/i.test(msg)) return;
    const key = `${kind}:${msg.slice(0, 80)}`;
    if (_clientErrSeen.has(key)) return;
    _clientErrSeen.add(key);
    _clientErrSent++;
    const ver = _bundleVersionTag();
    const srcRaw = String(source || '').replace(/\/s\/[a-z0-9][a-z0-9-]{0,30}(?=\/|$)/gi, '/s/[bar]');
    const src = (ver && !srcRaw.includes(ver)) ? (srcRaw ? `${srcRaw} (${ver})` : ver) : srcRaw;
    const payload = JSON.stringify({
      kind: String(kind || 'js_error').slice(0, 24),
      message: msg,
      source: src.slice(0, 120),
      path: _sanitizeErrPath(location.pathname || '/'),
    });
    fetch('./api/client-error', {
      method: 'POST',
      headers: _telemetryHeaders(),
      body: payload,
      keepalive: true,
    }).catch(() => {});
  } catch {}
}

let _uxEventSent = 0;
let _pageOpenTracked = false;
function trackUxEvent(event, detail = '') {
  try {
    if (_uxEventSent >= 40) return;
    const ev = String(event || '').trim().toLowerCase().slice(0, 32);
    if (!ev) return;
    if (ev === 'page_open') {
      if (_pageOpenTracked) return;
      _pageOpenTracked = true;
    }
    _uxEventSent++;
    fetch('./api/event', {
      method: 'POST',
      headers: _telemetryHeaders(),
      body: JSON.stringify({event: ev, detail: String(detail || '').slice(0, 80)}),
      keepalive: true,
    }).catch(() => {});
  } catch {}
}

if (typeof window !== 'undefined') {
  window.addEventListener('error', ev => {
    const tgt = ev.target;
    if (tgt && tgt !== window && tgt.tagName) {
      const tag = String(tgt.tagName || '').toLowerCase();
      if (tag === 'script' || tag === 'img' || tag === 'link') {
        const rawUrl = tgt.src || tgt.href || '';
        const cleanUrl = rawUrl.startsWith('data:') ? 'data:' : rawUrl.replace(/^https?:\/\/[^/]+/i, '').slice(0, 120);
        reportClientError('resource_err', `${tag} load failed: ${cleanUrl}`, tag);
      }
      return;
    }
    const src = ev.filename ? `${String(ev.filename).split('/').pop()}:${ev.lineno || 0}` : '';
    reportClientError('js_error', ev.message || ev.error?.message || 'Script error', src);
  }, true);
  window.addEventListener('unhandledrejection', ev => {
    const r = ev.reason;
    const msg = (r && typeof r === 'object') ? (r.message || r.name || String(r)) : String(r || '');
    if (!msg || /AbortError/i.test(msg)) return;
    const isNet = /NetworkError|Load failed|Failed to fetch|Timeout/i.test(msg);
    if (isNet && _isPageSuspending()) return;
    reportClientError(isNet ? 'network_error' : 'promise', msg, 'unhandledrejection');
  });
}
