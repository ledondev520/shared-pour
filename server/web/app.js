'use strict';
const $ = id => document.getElementById(id);
const SVG_NS = 'http://www.w3.org/2000/svg';
const AUTHOR_KEY = 'coffee_notebook_author';
const GUEST_ID_KEY = 'coffee_notebook_client_id';
const MY_COMMENTS_KEY = 'coffee_notebook_my_comments';
const BOOT_CACHE_KEY = 'coffee_notebook_boot_v1';
let sharePosterPromise = null;
let myCommentIds = new Set((() => { try { return JSON.parse(localStorage.getItem(MY_COMMENTS_KEY) || '[]'); } catch { return []; } })());
let guestInfo = {client_id: (() => { try { return localStorage.getItem(GUEST_ID_KEY) || ''; } catch { return ''; } })(), name: '咖友', custom: false, ip_name: '咖友', claimable_ip_count: 0};
function rememberMyComment(id) {
  if (!id) return;
  myCommentIds.add(id);
  try { localStorage.setItem(MY_COMMENTS_KEY, JSON.stringify([...myCommentIds].slice(-200))); } catch {}
}
function canDeleteComment(c) {
  if (!c) return false;
  if (c.is_mine || myCommentIds.has(c.id)) return true;
  const saved = (localStorage.getItem(AUTHOR_KEY) || '').trim();
  const mine = new Set([guestInfo.name, saved, guestName].filter(Boolean));
  return Boolean(c.author && mine.has(c.author));
}
let brews = [], beanList = [], current = null, view = 'all', metric = 'w', showPractice = false;
let dirty = false, playing = false, animation = 0, lastFrame = 0, busy = false;
let guestName = '咖友', lastVersions = {brews: '', beans: ''}, pendingCommentPhoto = null;
let pollTimer = 0, pollDelayMs = 25000, cachedAdvisor = null;
let activeThreadReply = {brewId: null, parentId: null, draft: '', photo: null};
const _initParams = new URLSearchParams(location.search);
let initialBrewId = Number(_initParams.get('brew')) > 0 ? Number(_initParams.get('brew')) : null;
let pendingScrollTasting = location.hash === '#tasting';
const detailCache = new Map();
const flowCache = new WeakMap();

const detailIsPending = d => Boolean(d && (
  d.status === 'running' || d.ai_review?.status === 'pending' ||
  (d.comments || []).some(c => c.ai_reply_status === 'pending' || c.guide_status === 'pending')
));

const date = ms => new Date(ms).toLocaleString('zh-CN', {month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit',hour12:false});
const duration = ms => `${Math.floor(ms/60000)}:${String(Math.floor(ms/1000)%60).padStart(2,'0')}`;
const grams = cg => cg == null ? '—' : (cg/100).toFixed(1);

function statusText(b) {
  if (b.status === 'running') return '计时中';
  if (b.status === 'interrupted') return '连接中断';
  if (b.trimmed) return '已截尾';
  return '已收好';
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

function normalizeDetail(d) {
  if (!d) return d;
  if (d.points_packed && !d.points) {
    d.points = d.points_packed.map(p => ({t: p[0], w: p[1], f: p[2], gap: Boolean(p[3])}));
  }
  return d;
}

async function api(path, body) {
  const headers = {};
  if (guestInfo.client_id) headers['X-Guest-Id'] = guestInfo.client_id;
  const options = body === undefined ? {headers} : {
    method: 'POST',
    headers: {...headers, 'Content-Type': 'application/json', 'X-Notebook': '1'},
    body: JSON.stringify(body),
  };
  const timeoutMs = (path.includes('/advisor') || path.includes('/share-card')) ? 60000 : 25000;
  const response = await fetch('.' + path, {...options, cache: 'no-store', signal: AbortSignal.timeout(timeoutMs)});
  const data = await response.json();
  if (!response.ok) {
    if (response.status === 401 && path !== '/api/login') showLogin();
    throw new Error(data.error || '暂时无法连接，请重试');
  }
  return data;
}

function showLogin() { pause(); $('login').hidden = false; $('app').hidden = true; }

async function login(key) {
  await api('/api/login', {key});
  $('access-key').value = '';
  $('login').hidden = true;
  $('app').hidden = false;
  await bootstrapLoad();
}

$('login-form').addEventListener('submit', async e => {
  e.preventDefault();
  const button = e.submitter;
  button.disabled = true;
  try { await login($('access-key').value.trim()); }
  catch (error) { $('login-error').textContent = error.message; }
  finally { button.disabled = false; }
});

function element(tag, className, text) {
  const el = document.createElement(tag);
  if (className) el.className = className;
  if (text != null) el.textContent = text;
  return el;
}

function visibleBrews() {
  return brews.filter(b => showPractice || !b.practice);
}

function buildRecordButton(b, isSheet) {
  const selected = current?.id === b.id;
  if (isSheet) {
    const row = element('button', 'sheet-row' + (selected ? ' selected' : ''));
    row.type = 'button';
    row.setAttribute('aria-pressed', String(selected));
    row.dataset.brewId = b.id;

    const left = element('div', 'sheet-row-left');
    const titleLine = element('div', 'sheet-row-title');
    titleLine.append(element('strong', '', b.bean || `手冲 ${String(b.id).padStart(2, '0')}`));
    if (b.practice) titleLine.append(element('span', 'sheet-tag', '练习'));
    else if (b.status === 'running') titleLine.append(element('span', 'sheet-tag', '计时中'));
    else if (b.status === 'interrupted') titleLine.append(element('span', 'sheet-tag', '中断'));
    const metaParts = [date(b.started_ms)];
    if (b.dose_g) metaParts.push(`${b.dose_g}g`);
    if (b.temp_c) metaParts.push(`${b.temp_c}°C`);
    left.append(titleLine, element('span', 'sheet-row-meta', metaParts.join(' · ')));

    const right = element('div', 'sheet-row-right');
    if (b.comment_count > 0 || b.liked) {
      const badges = element('span', 'record-badges');
      if (b.comment_count > 0) {
        const c = element('span', 'badge-item');
        c.append(svgIcon('comment', false), element('span', '', String(b.comment_count)));
        badges.append(c);
      }
      if (b.liked) {
        const h = element('span', 'badge-item badge-heart');
        h.append(svgIcon('heart', true));
        badges.append(h);
      }
      right.append(badges);
    }
    const nums = element('div', 'sheet-row-nums');
    const wt = document.createElement('span');
    wt.append(document.createTextNode(grams(b.final_cg)), element('small', '', 'g'));
    nums.append(wt, element('span', 'sheet-row-dur', duration(b.duration_ms)));
    right.append(nums);

    row.append(left, right);
    row.addEventListener('click', () => { $('brew-sheet').hidden = true; selectBrew(b.id); });
    return row;
  }

  const button = element('button', 'record' + (selected ? ' selected' : ''));
  button.type = 'button';
  button.setAttribute('aria-pressed', String(selected));
  button.dataset.brewId = b.id;

  const top = element('div', 'record-top');
  top.append(element('span', '', date(b.started_ms)));
  const badges = element('span', 'record-badges');
  if (b.comment_count > 0) {
    const c = element('span', 'badge-item');
    c.append(svgIcon('comment', false), element('span', '', String(b.comment_count)));
    badges.append(c);
  }
  if (b.liked) {
    const h = element('span', 'badge-item badge-heart');
    h.append(svgIcon('heart', true));
    badges.append(h);
  }
  top.append(badges);

  const name = element('h3', '', b.bean || `手冲 ${String(b.id).padStart(2, '0')}`);
  const values = element('div', 'record-data');
  const weight = element('span', '', grams(b.final_cg));
  weight.append(element('small', '', 'g'));
  values.append(weight, element('span', '', duration(b.duration_ms)));
  const st = element('span', 'record-status', (b.practice ? '练习 · ' : '') + statusText(b));
  button.append(top, name, values, st);
  button.addEventListener('click', () => selectBrew(b.id));
  return button;
}

function renderList() {
  const list = $('brew-list');
  const sheetList = $('sheet-list');
  list.replaceChildren();
  sheetList.replaceChildren();
  const practiceCount = brews.filter(b => b.practice).length;
  const filtered = visibleBrews();
  $('toggle-practice').hidden = practiceCount === 0;
  $('sheet-practice-toggle').hidden = practiceCount === 0;
  if (practiceCount > 0) {
    $('toggle-practice').textContent = showPractice ? `隐藏 ${practiceCount} 条短练习` : `显示 ${practiceCount} 条短练习`;
    $('sheet-practice-toggle').textContent = showPractice ? '隐藏短练习' : `短练习 (${practiceCount})`;
  }
  $('empty').hidden = filtered.length > 0;
  if (!filtered.length) $('detail').hidden = true;
  for (const b of filtered) {
    list.append(buildRecordButton(b, false));
    sheetList.append(buildRecordButton(b, true));
  }
  if (current) {
    $('picker-label').textContent = `${date(current.started_ms).slice(0, 5)} · ${current.bean || '手冲 ' + String(current.id).padStart(2, '0')}`;
  } else {
    $('picker-label').textContent = filtered.length ? '选择冲煮记录' : '暂无记录';
  }
}

for (const id of ['toggle-practice', 'sheet-practice-toggle']) {
  $(id).addEventListener('click', () => { showPractice = !showPractice; renderList(); });
}

$('brew-picker-btn').addEventListener('click', () => {
  renderList();
  $('brew-sheet').hidden = false;
});
$('sheet-close').addEventListener('click', () => { $('brew-sheet').hidden = true; });
$('brew-sheet').addEventListener('click', e => { if (e.target === $('brew-sheet')) $('brew-sheet').hidden = true; });

function setView(next) {
  view = next;
  document.querySelectorAll('.tab').forEach(b => {
    const selected = b.dataset.view === next;
    b.classList.toggle('selected', selected);
    b.setAttribute('aria-pressed', String(selected));
  });
  $('records-view').hidden = next !== 'all';
  $('beans-view').hidden = next !== 'beans';
  if (next === 'beans') { pause(); renderBeans(); }
  else {
    renderList();
    const vis = visibleBrews();
    if (vis.length && (!current || !vis.some(b => b.id === current.id))) {
      selectBrew(vis[0].id);
    } else {
      drawChart();
    }
  }
}

document.querySelectorAll('.tab').forEach(b => b.addEventListener('click', () => setView(b.dataset.view)));
$('active-bean-bar').addEventListener('click', () => setView('beans'));
$('desk-bean-bar').addEventListener('click', () => setView('beans'));

function renderBeanSelect(selectedId, fallbackName = '') {
  const sel = $('bean-select');
  sel.replaceChildren();
  const none = document.createElement('option');
  none.value = '';
  none.textContent = (!selectedId && fallbackName)
    ? `${fallbackName}（未入库）`
    : (beanList.length ? '不关联豆库' : '先去「豆子」拍卡');
  sel.append(none);
  for (const b of beanList) {
    const opt = document.createElement('option');
    opt.value = String(b.id);
    const meta = [b.roast_level, b.process].filter(Boolean).join(' · ');
    opt.textContent = (b.active ? '[在喝] ' : '') + b.name + (meta ? ` · ${meta}` : '');
    sel.append(opt);
  }
  sel.value = selectedId ? String(selectedId) : '';
}

$('bean-select').addEventListener('change', () => {
  dirty = true;
  $('save-state').textContent = '未保存';
  const id = Number($('bean-select').value);
  const found = beanList.find(b => b.id === id);
  if (found && !$('dose').value && found.recipe?.dose_g) {
    $('dose').placeholder = String(found.recipe.dose_g);
  }
});

function formatAgo(age, online) {
  if (!Number.isFinite(age)) return '未连接';
  if (online) return `${Math.max(1, Math.ceil(age))}秒前`;
  if (age < 60) return `${Math.max(1, Math.floor(age))}秒前`;
  if (age < 3600) return `${Math.floor(age / 60)}分钟前`;
  if (age < 86400) return `${Math.floor(age / 3600)}小时前`;
  return `${Math.floor(age / 86400)}天前`;
}

function renderStatus(data) {
  const last = data.latest;
  const age = last ? Math.max(0, (data.now_ms - last.received_ms) / 1000) : Infinity;
  const online = age < 20;
  $('connection').classList.toggle('online', online);
  $('connection-text').textContent = online ? `在线 · ${last.battery_pct ?? '—'}%` : '待机';

  const wt = last ? grams(last.weight_cg) : '—';
  const tm = last ? duration(last.timer_ms) : '—';
  const pd = data.pending_dose && !data.running_brew_id ? ` · 已识粉 ${data.pending_dose.g}g` : '';
  const hint = formatAgo(age, online) + pd;
  $('live-weight').textContent = wt;
  $('live-timer').textContent = tm;
  $('live-hint').textContent = hint;
  $('desk-live-weight').textContent = wt;
  $('desk-live-timer').textContent = tm;
  $('desk-live-hint').textContent = hint;
  $('live-banner').hidden = !(online || data.running_brew_id);

  $('total-count').textContent = data.stats.total || 0;
  $('bean-count').textContent = data.stats.beans || 0;
  if (data.guest && typeof applyGuestProfile === 'function') applyGuestProfile(data.guest);
  else if (data.guest_name) {
    guestName = data.guest_name;
    if ($('guest-label')) $('guest-label').textContent = guestName;
  }
  const ab = data.active_bean;
  const shortName = ab ? ab.name.split(/[·\s]/)[0] : '';
  const mobileLabel = ab ? `${shortName}${ab.remaining_g != null ? ` · 剩${ab.remaining_g}g` : ''}` : '拍豆卡';
  const deskLabel = ab ? `${ab.name}${ab.remaining_g != null ? ` · 剩${ab.remaining_g}g` : ''}` : '';
  $('active-bean-label').textContent = mobileLabel;
  $('desk-bean-bar').hidden = !ab;
  if (ab) $('desk-bean-label').textContent = `正在喝 · ${deskLabel}`;

  pollDelayMs = (online || data.running_brew_id || data.pending_ai) ? 4000 : 25000;
}

function schedulePoll() {
  clearTimeout(pollTimer);
  pollTimer = setTimeout(pollStatus, pollDelayMs);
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

function saveBootSnapshot(data) {
  if (!data || !data.status) return;
  try {
    localStorage.setItem(BOOT_CACHE_KEY, JSON.stringify({
      saved_ms: Date.now(),
      status: data.status,
      brews: data.brews || [],
      beans: data.beans || [],
      detail: data.detail || null,
      advisor: data.advisor || null,
    }));
  } catch {}
}

function readBootSnapshot() {
  try {
    const raw = localStorage.getItem(BOOT_CACHE_KEY);
    if (!raw) return null;
    const snap = JSON.parse(raw);
    if (!snap || !snap.status || (Date.now() - (snap.saved_ms || 0)) > 86400000 * 7) return null;
    if (initialBrewId && snap.detail?.id !== initialBrewId) return null;
    return snap;
  } catch {
    return null;
  }
}

function applyBootstrapData(data, isFresh) {
  $('app').hidden = false;
  if ($('boot-skeleton')) $('boot-skeleton').hidden = true;
  brews = data.brews || [];
  beanList = data.beans || [];
  cachedAdvisor = data.advisor || null;
  if (isFresh && data.status?.versions) lastVersions = data.status.versions;
  renderStatus(data.status);
  if (data.detail) {
    const d = normalizeDetail(data.detail);
    if (isFresh && !detailIsPending(d)) detailCache.set(d.id, d);
    setDetail(d, true);
  }
  renderList();
  if (view === 'beans') renderBeans();
  if (isFresh) {
    saveBootSnapshot(data);
    if (initialBrewId && current && current.id === initialBrewId && pendingScrollTasting) {
      pendingScrollTasting = false;
      requestAnimationFrame(() => {
        const ts = $('tasting-section');
        if (ts) ts.scrollIntoView({behavior: 'smooth', block: 'start'});
      });
      toast('已直达这杯冲煮记录，写下你的品鉴感受吧');
    }
    initialBrewId = null;
    $('network-error').hidden = true;
  }
}

async function bootstrapLoad() {
  if (busy) return;
  busy = true;
  try {
    const inline = readInlineBootData();
    if (inline && (!initialBrewId || inline.detail?.id === initialBrewId)) {
      applyBootstrapData(inline, true);
      return;
    }
    const snap = readBootSnapshot();
    if (snap) applyBootstrapData(snap, false);
    const bootUrl = initialBrewId ? `/api/bootstrap?brew=${initialBrewId}` : '/api/bootstrap';
    const data = await api(bootUrl);
    applyBootstrapData(data, true);
  } catch (error) {
    if ($('boot-skeleton')) $('boot-skeleton').hidden = true;
    if ($('app').hidden) { showLogin(); $('login-error').textContent = error.message; }
    else { $('network-error').textContent = error.message; $('network-error').hidden = false; }
  } finally {
    busy = false;
    schedulePoll();
  }
}

async function pollStatus() {
  if (busy || document.hidden || $('app').hidden) { schedulePoll(); return; }
  busy = true;
  try {
    const st = await api('/api/status');
    renderStatus(st);
    const v = st.versions || {};
    const brewsChanged = v.brews !== lastVersions.brews;
    const beansChanged = v.beans !== lastVersions.beans;
    const prevTopId = brews.reduce((m, b) => Math.max(m, b.id || 0), 0);
    const jobs = [];
    if (brewsChanged) jobs.push(api('/api/brews').then(list => { brews = list; detailCache.clear(); }));
    if (beansChanged) jobs.push(api('/api/beans').then(list => { beanList = list; }));
    const needDetail = current && !playing && (brewsChanged || detailIsPending(current) || st.running_brew_id === current.id);
    if (needDetail) {
      jobs.push(api(`/api/brews/${current.id}?compact=1`).then(d => {
        const norm = normalizeDetail(d);
        if (!detailIsPending(norm)) detailCache.set(norm.id, norm);
        setDetail(norm, false);
      }));
    }
    if (jobs.length) {
      await Promise.all(jobs);
      lastVersions = v;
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
    }
    $('network-error').hidden = true;
  } catch (error) {
    $('network-error').textContent = error.message;
    $('network-error').hidden = false;
  } finally {
    busy = false;
    schedulePoll();
  }
}

async function forceRefresh() {
  detailCache.clear();
  lastVersions = {brews: '', beans: ''};
  await pollStatus();
}

async function selectBrew(id) {
  if (dirty && id !== current?.id && !confirm('参数有未保存修改，确定切换？')) return;
  try {
    let data = detailCache.get(id);
    if (!data) {
      data = normalizeDetail(await api(`/api/brews/${id}?compact=1`));
      if (!detailIsPending(data)) detailCache.set(id, data);
    }
    pause();
    dirty = false;
    setDetail(data, true);
    renderList();
    const topId = (brews.find(b => !b.practice) || brews[0])?.id;
    try { history.replaceState(null, '', id === topId ? location.pathname : `?brew=${id}`); } catch {}
  } catch (error) {
    toast(error.message);
  }
}

function loadSharePoster() {
  if (typeof openBrewShareSheet === 'function') return Promise.resolve();
  if (sharePosterPromise) return sharePosterPromise;
  const src = document.body?.dataset?.posterSrc || 'share_poster.js';
  sharePosterPromise = new Promise((resolve, reject) => {
    const s = document.createElement('script');
    s.src = src;
    s.async = true;
    s.onload = () => resolve();
    s.onerror = () => { sharePosterPromise = null; reject(new Error('图卡组件加载失败，请重试')); };
    document.head.append(s);
  });
  return sharePosterPromise;
}

$('share-sheet-close')?.addEventListener('click', () => {
  const bd = $('share-sheet-backdrop');
  if (bd) { bd.hidden = true; bd.setAttribute('aria-hidden', 'true'); }
});

$('brew-share-btn').addEventListener('click', async () => {
  if (!current) return;
  const brewSnap = current;
  const bd = $('share-sheet-backdrop');
  const needsLoad = typeof openBrewShareSheet !== 'function';
  if (needsLoad && bd) {
    bd.hidden = false;
    bd.setAttribute('aria-hidden', 'false');
    if ($('share-poster-img')) $('share-poster-img').hidden = true;
    if ($('share-poster-loading')) $('share-poster-loading').hidden = false;
  }
  try {
    await loadSharePoster();
  } catch (err) {
    if (bd) { bd.hidden = true; bd.setAttribute('aria-hidden', 'true'); }
    toast(err?.message || '图卡组件加载失败');
    return;
  }
  if ((needsLoad && bd && bd.hidden) || typeof openBrewShareSheet !== 'function') return;
  const target = (current && current.id === brewSnap.id) ? current : brewSnap;
  const linkedBean = beanList.find(b => b.id === target.bean_id) || target.bean_card || null;
  openBrewShareSheet(target, linkedBean, {
    fetchShareCard: async bid => {
      const card = await api(`/api/brews/${bid}/share-card`, {});
      if (current && current.id === bid) {
        current.share_card = card;
        detailCache.set(bid, current);
      }
      return card;
    },
  });
});

async function deleteBrewComment(commentId, replyCount) {
  if (!current) return;
  const msg = replyCount > 0 ? `确定删除这条评论吗？下面的 ${replyCount} 条回复也会一并删除。` : '确定删除这条评论吗？';
  if (!confirm(msg)) return;
  const id = current.id;
  try {
    const data = normalizeDetail(await api(`/api/brews/${id}/comments/${commentId}/delete?compact=1`, {}));
    if (activeThreadReply.parentId === commentId) activeThreadReply = {brewId: id, parentId: null, draft: '', photo: null};
    detailCache.set(id, data);
    if (current.id === id) setDetail(data, false);
    brews = brews.map(b => b.id === id ? {...b, comment_count: data.comment_count} : b);
    renderList();
    toast('已删除评论');
  } catch (err) { toast(err.message); }
}

function appendCommentBody(box, c, replyCount = 0) {
  const meta = element('div', 'comment-meta');
  const authorWrap = document.createElement('span');
  authorWrap.append(element('span', 'comment-author', c.author || '咖友'));
  if (c.taste_label) authorWrap.append(element('span', 'comment-taste', c.taste_label));
  const rightMeta = element('span', 'comment-meta-right');
  rightMeta.append(element('span', '', date(c.created_ms)));
  if (canDeleteComment(c)) {
    const del = element('button', 'comment-del-btn');
    del.type = 'button';
    del.setAttribute('aria-label', '删除评论');
    del.title = '删除评论';
    del.append(svgIcon('trash', false));
    del.addEventListener('click', () => deleteBrewComment(c.id, replyCount));
    rightMeta.append(del);
  }
  meta.append(authorWrap, rightMeta);
  box.append(meta);
  if (c.content) box.append(element('p', 'comment-body', c.content));
  const pair = {
    url: c.guide_url || c.image_url,
    caption: c.guide_url ? (c.guide_caption || '下一步注水方向图') : '冲煮后粉层原图',
    altUrl: c.guide_url && c.image_url ? c.image_url : null,
    altCaption: '冲煮后粉层原图',
    toAlt: '看原粉层',
    toMain: '看方向图',
  };
  if (c.image_url) {
    const img = element('img', 'comment-photo');
    img.src = c.image_url; img.alt = '品鉴照片'; img.loading = 'lazy';
    img.addEventListener('click', () => openPairLightbox(pair, Boolean(c.guide_url)));
    box.append(img);
  }
  if (c.ai_reply_status === 'pending') {
    const rp = element('div', 'comment-reply pending');
    rp.append(element('span', 'ai-spinner'), element('span', '', c.has_image ? 'Leon 正在看粉层与曲线...' : 'Leon 正在顺着聊回复...'));
    box.append(rp);
  } else if (c.ai_reply || c.guide_status === 'pending' || c.guide_url) {
    const rp = element('div', 'comment-reply');
    const head = element('div', 'comment-reply-head');
    head.append(svgIcon('spark', false), element('span', '', 'Leon 回复'));
    rp.append(head);
    if (c.ai_reply) rp.append(element('p', '', c.ai_reply));
    if (c.guide_status === 'pending') {
      const gp = element('div', 'comment-guide-pending');
      gp.append(element('span', 'ai-spinner'), element('span', '', '正在原粉层图上绘制下一步注水方向图（约 25 秒）...'));
      rp.append(gp);
    } else if (c.guide_url) {
      const fig = element('div', 'comment-guide');
      const gimg = document.createElement('img');
      gimg.src = c.guide_url; gimg.alt = c.guide_caption || '注水方向图'; gimg.loading = 'lazy';
      gimg.addEventListener('click', () => openPairLightbox(pair, false));
      const foot = element('div', 'comment-guide-foot');
      foot.append(element('span', '', c.guide_caption || '下一步注水方向示意'));
      if (c.image_url) {
        const cmp = element('button', 'quiet-btn copy-btn', '原图');
        cmp.type = 'button';
        cmp.addEventListener('click', () => openPairLightbox(pair, true));
        foot.append(cmp);
      }
      fig.append(gimg, foot);
      rp.append(fig);
    } else if (c.guide_status === 'error') {
      rp.append(element('p', 'muted-sm', '方向图暂时未能生成，文字建议已就绪。'));
    }
    box.append(rp);
  }
}

async function submitThreadReply(parentId, inputEl, sendBtn) {
  if (!current) return;
  const content = (inputEl.value || '').trim();
  const photo = activeThreadReply.parentId === parentId ? activeThreadReply.photo : null;
  if (!content && !photo) { toast('写一句接着聊或拍一张粉层图'); return; }
  const author = guestInfo.custom ? guestInfo.name : '';
  sendBtn.disabled = true;
  const id = current.id;
  const payload = {parent_id: parentId, author, content};
  if (photo) payload.image_data = photo;
  const prevIds = new Set((current.comments || []).map(c => c.id));
  try {
    const data = normalizeDetail(await api(`/api/brews/${id}/comments?compact=1`, payload));
    for (const c of (data.comments || [])) if (!prevIds.has(c.id)) rememberMyComment(c.id);
    activeThreadReply = {brewId: id, parentId, draft: '', photo: null};
    if (detailIsPending(data)) { detailCache.delete(id); pollDelayMs = 3000; schedulePoll(); }
    else detailCache.set(id, data);
    if (current.id === id) setDetail(data, false);
    brews = brews.map(b => b.id === id ? {...b, comment_count: data.comment_count} : b);
    renderList();
    toast(detailIsPending(data) ? '已发送，Leon 正在接着聊...' : '已回复');
  } catch (err) { toast(err.message); }
  finally { sendBtn.disabled = false; }
}

function renderComments(comments) {
  const prevEl = document.activeElement;
  const restoreFocus = Boolean(prevEl && prevEl.classList?.contains('thread-reply-input'));
  const selPos = restoreFocus ? prevEl.selectionStart : null;
  const list = $('comment-list');
  list.replaceChildren();
  const items = comments || [];
  $('comment-count').textContent = String(items.length);
  const tsum = $('taste-summary');
  if (tsum) {
    tsum.replaceChildren();
    const counts = {};
    for (const c of items) if (c.taste_label) counts[c.taste_label] = (counts[c.taste_label] || 0) + 1;
    for (const [lb, cnt] of Object.entries(counts)) tsum.append(element('span', 'taste-pill', `${lb} ${cnt}`));
  }
  const rv = current?.ai_review;
  const canReflect = Boolean(
    current && !current.practice && current.ai_enabled && items.length > 0 &&
    current.status !== 'running' && (!rv || (rv.status !== 'pending' && (!(rv.max_runs > 0) || rv.run_count < rv.max_runs)))
  );
  $('reflect-btn').hidden = !canReflect;
  if ($('reflect-btn').parentElement) $('reflect-btn').parentElement.hidden = !canReflect;
  if (!items.length) {
    list.append(element('p', 'comment-empty', `不填昵称将自动署名「${guestName}」，写下喝后感即可。`));
    return;
  }
  const rootIds = new Set(items.filter(c => !c.parent_id).map(c => c.id));
  const roots = [], byParent = new Map();
  for (const c of items) {
    if (c.parent_id && rootIds.has(c.parent_id)) {
      if (!byParent.has(c.parent_id)) byParent.set(c.parent_id, []);
      byParent.get(c.parent_id).push(c);
    } else {
      roots.push(c);
    }
  }
  let focusInput = null;
  for (const root of roots) {
    const card = element('div', 'comment-card');
    const replies = byParent.get(root.id) || [];
    appendCommentBody(card, root, replies.length);
    if (replies.length) {
      const thread = element('div', 'comment-thread');
      for (const r of replies) {
        const item = element('div', 'comment-thread-item');
        appendCommentBody(item, r, 0);
        thread.append(item);
      }
      card.append(thread);
    }
    const isOpen = activeThreadReply.brewId === current?.id && activeThreadReply.parentId === root.id;
    const foot = element('div', 'comment-foot');
    const replyBtn = element('button', 'thread-toggle-btn');
    replyBtn.type = 'button';
    replyBtn.append(svgIcon('comment', isOpen), element('span', '', isOpen ? '收起' : (replies.length ? `继续聊 (${replies.length})` : '回复')));
    replyBtn.addEventListener('click', () => {
      activeThreadReply = isOpen
        ? {brewId: current?.id, parentId: null, draft: '', photo: null}
        : {brewId: current?.id, parentId: root.id, draft: '', photo: null};
      renderComments(current?.comments || []);
      const inp = list.querySelector('.thread-reply-input');
      if (inp) inp.focus({preventScroll: true});
    });
    foot.append(replyBtn);
    card.append(foot);

    if (isOpen) {
      const form = element('form', 'thread-reply-form');
      const fileInp = document.createElement('input');
      fileInp.type = 'file'; fileInp.accept = 'image/*'; fileInp.hidden = true;
      const inp = element('input', 'thread-reply-input');
      inp.maxLength = 500;
      inp.placeholder = '接着聊或追问 Leon...';
      inp.setAttribute('aria-label', '回复这条品鉴');
      inp.value = activeThreadReply.draft || '';
      inp.addEventListener('input', () => { activeThreadReply.draft = inp.value; });
      const photoBtn = element('button', 'icon-btn thread-photo-btn' + (activeThreadReply.photo ? ' has-photo' : ''));
      photoBtn.type = 'button'; photoBtn.setAttribute('aria-label', '拍粉层或传照片');
      photoBtn.append(svgIcon('camera', false));
      photoBtn.addEventListener('click', () => { fileInp.value = ''; fileInp.click(); });
      fileInp.addEventListener('change', async () => {
        const f = fileInp.files[0]; if (!f) return;
        photoBtn.disabled = true;
        try {
          activeThreadReply.photo = await compressImage(f);
          photoBtn.classList.add('has-photo');
          toast('照片已附上，点发送一起发给 Leon');
        } catch (err) { toast(err.message); }
        finally { photoBtn.disabled = false; }
      });
      const sendBtn = element('button', 'send-btn thread-send-btn');
      sendBtn.type = 'submit'; sendBtn.setAttribute('aria-label', '发送回复');
      sendBtn.append(svgIcon('send', false));
      form.addEventListener('submit', e => { e.preventDefault(); submitThreadReply(root.id, inp, sendBtn); });
      form.append(fileInp, inp, photoBtn, sendBtn);
      card.append(form);
      focusInput = inp;
    }
    list.append(card);
  }
  if (restoreFocus && focusInput) {
    focusInput.focus();
    if (selPos != null) try { focusInput.setSelectionRange(selPos, selPos); } catch {}
  }
}

$('reflect-btn').addEventListener('click', () => { if (current && typeof triggerReview === 'function') triggerReview(current.id); });

function setDetail(data, reset) {
  if (reset && activeThreadReply.brewId !== data.id) {
    activeThreadReply = {brewId: data.id, parentId: null, draft: '', photo: null};
  }
  current = data;
  $('detail').hidden = false;
  $('brew-title').textContent = data.bean || `手冲 ${String(data.id).padStart(2, '0')}`;
  const metaBits = [date(data.started_ms), (data.practice ? '练习 · ' : '') + statusText(data)];
  if (data.dose_g) metaBits.push(`${data.dose_g}g`);
  if (data.temp_c) metaBits.push(`${data.temp_c}°C`);
  $('brew-status').textContent = metaBits.join(' · ');
  const chip = $('brew-bean-chip');
  if (data.bean_card) {
    const parts = [data.bean_card.roast_level, data.bean_card.process, data.bean_card.notes].filter(Boolean);
    if (data.bean_card.recipe_note) parts.push('共享配方已进化');
    chip.hidden = !parts.length;
    chip.textContent = parts.join(' · ');
  } else {
    chip.hidden = true;
  }
  $('brew-share-btn').hidden = Boolean(data.practice || data.status === 'running');
  $('like').setAttribute('aria-pressed', String(data.liked));
  $('duration').textContent = duration(data.duration_ms);
  $('final-weight').textContent = grams(data.final_cg) + ' g';
  $('ratio').textContent = data.dose_g && data.final_cg > 0 ? '1 : ' + (data.final_cg / 100 / data.dose_g).toFixed(1) : '—';
  const warnings = [];
  if (data.partial) warnings.push('连接时计时已开始，开头可能不完整。');
  if (data.has_gap) warnings.push('过程中有数据间断，曲线留空。');
  if (data.final_cg < 0) warnings.push('结束重量为负，已保留为练习参考。');
  if (data.status === 'interrupted') warnings.push('未收到停表，显示已收到部分。');
  $('quality').hidden = !warnings.length;
  $('quality').textContent = warnings.join(' ');
  if (!dirty) {
    renderBeanSelect(data.bean_id, data.bean);
    $('dose').value = data.dose_g ?? '';
    $('temp').value = data.temp_c ?? '';
    $('notes').value = data.notes;
  }
  renderReview(data);
  renderComments(data.comments);
  const max = Math.max(.1, data.duration_ms / 1000);
  $('timeline').max = max;
  if (reset || data.status === 'running') $('timeline').value = max;
  drawChart();
}

function getSmoothedFlow(rawPoints) {
  let cached = flowCache.get(rawPoints);
  if (cached) return cached;
  const shown = rawPoints.filter(p => p.f != null);
  const sum = [0];
  for (const p of shown) sum.push(sum[sum.length - 1] + Math.min(1500, Math.max(-500, p.f)));
  let a = 0, b = 0;
  cached = shown.map(p => {
    while (shown[a].t < p.t - 500) a++;
    while (b < shown.length && shown[b].t <= p.t + 500) b++;
    return {...p, f: (sum[b] - sum[a]) / (b - a)};
  });
  flowCache.set(rawPoints, cached);
  return cached;
}

function drawChart() {
  if (!current || !current.points) return;
  const points = metric === 'f' ? getSmoothedFlow(current.points) : current.points.filter(p => p.w != null);
  const tl = typeof getCoachingTimeline === 'function' ? getCoachingTimeline(current.ai_review) : [];
  const cmpBtn = $('compare-chart');
  if (cmpBtn) {
    cmpBtn.hidden = !tl.length;
    cmpBtn.setAttribute('aria-pressed', String(Boolean(tl.length && showGhostCurve)));
  }
  const ghost = (tl.length && showGhostCurve && typeof buildGhostSeries === 'function') ? buildGhostSeries(tl, metric) : [];
  const limit = Number($('timeline').value) * 1000;
  const width = Math.max(280, $('chart').clientWidth || 320);
  const height = width < 450 ? 196 : 250;
  const left = 36, right = 12, top = 16, bottom = 28;
  $('chart').setAttribute('viewBox', `0 0 ${width} ${height}`);
  const values = points.map(p => p[metric] / 100).concat(ghost.map(g => g.v));
  const low = Math.min(0, ...values);
  const high = Math.max(1, ...values);
  const padding = (high - low) * .12;
  const min = low < 0 ? low - padding : 0;
  const max = high + padding;
  const ghostMaxMs = ghost.length ? ghost[ghost.length - 1].t * 1000 : 0;
  const xmax = Math.max(1000, current.duration_ms, ghostMaxMs);
  const x = t => left + (width - left - right) * t / xmax;
  const y = v => height - bottom - (height - top - bottom) * (v - min) / (max - min);
  let markup = '';
  for (let i = 0; i <= 4; i++) {
    const v = min + (max - min) * i / 4;
    const yy = y(v);
    markup += `<line x1="${left}" y1="${yy}" x2="${width - right}" y2="${yy}" stroke="#e5e7df" stroke-dasharray="3 4"/><text x="${left - 7}" y="${yy + 4}" text-anchor="end" fill="#777e70" font-size="11">${v.toFixed(metric === 'f' ? 1 : 0)}</text>`;
  }
  for (let i = 0; i <= 4; i++) {
    const t = xmax * i / 4;
    markup += `<text x="${x(t)}" y="${height - 6}" text-anchor="middle" fill="#777e70" font-size="11">${Math.round(t / 1000)}s</text>`;
  }
  if (ghost.length) {
    let gpath = '';
    for (let i = 0; i < ghost.length; i++) {
      const gx = x(ghost[i].t * 1000).toFixed(2), gy = y(ghost[i].v).toFixed(2);
      gpath += (i === 0 ? 'M' : 'L') + gx + ' ' + gy + ' ';
    }
    markup += `<path d="${gpath}" fill="none" stroke="#c27d38" stroke-width="2" stroke-dasharray="5 4" stroke-linejoin="round" opacity="0.88"/>`;
    const marks = ghost.filter(g => g.mark);
    const dense = marks.length > 5;
    marks.forEach((g, idx) => {
      const gx = x(g.t * 1000), gy = y(g.v);
      markup += `<circle cx="${gx.toFixed(1)}" cy="${gy.toFixed(1)}" r="${dense ? 2.4 : 3}" fill="#c27d38" stroke="#fffef9" stroke-width="1.3"/>`;
      if (!dense || idx === 0 || idx === Math.floor((marks.length - 1) / 2) || idx === marks.length - 1) {
        markup += `<text x="${Math.min(width - 28, gx + 4).toFixed(1)}" y="${Math.max(top + 10, gy - 6).toFixed(1)}" fill="#a36222" font-size="10" font-weight="600">${g.mark}</text>`;
      }
    });
  }
  let path = '', previous = null, last = null;
  for (const p of points) {
    if (p.t > limit) break;
    const move = !previous || p.gap;
    path += (move ? 'M' : 'L') + x(p.t).toFixed(2) + ' ' + y(p[metric] / 100).toFixed(2) + ' ';
    previous = p;
    last = p;
  }
  if (path) markup += `<path d="${path}" fill="none" stroke="#385b43" stroke-width="2.4" stroke-linejoin="round" stroke-linecap="round"/>`;
  if (last) {
    markup += `<line x1="${x(last.t)}" y1="${top}" x2="${x(last.t)}" y2="${height - bottom}" stroke="#b3bdaa" stroke-dasharray="3 4"/><circle cx="${x(last.t)}" cy="${y(last[metric] / 100)}" r="4" fill="#385b43" stroke="#fffef9" stroke-width="2"/>`;
  }
  if (!points.length) markup += `<text x="${width / 2}" y="${height / 2}" text-anchor="middle" fill="#777e70" font-size="13">等待曲线数据</text>`;
  $('chart').innerHTML = markup;
  $('chart').setAttribute('aria-label', `${metric === 'w' ? '重量' : '流速'}曲线，共 ${points.length} 点`);
  $('replay-value').textContent = `${(Math.min(limit, current.duration_ms) / 1000).toFixed(1)}s · ${last ? (last[metric] / 100).toFixed(1) : '—'}${metric === 'w' ? 'g' : 'g/s'}`;
}

function pause() {
  playing = false;
  cancelAnimationFrame(animation);
  if (typeof stopPacer === 'function') stopPacer();
  setPlayIcon(false);
  $('play').setAttribute('aria-label', '播放回放');
}

function tick(now) {
  if (!playing) return;
  const elapsed = (now - lastFrame) / 1000;
  lastFrame = now;
  const t = Math.min(Number($('timeline').max), Number($('timeline').value) + elapsed * 4);
  $('timeline').value = t;
  drawChart();
  if (t >= Number($('timeline').max)) pause();
  else animation = requestAnimationFrame(tick);
}

$('play').addEventListener('click', () => {
  if (!current) return;
  if (playing) { pause(); return; }
  if (Number($('timeline').value) >= Number($('timeline').max)) $('timeline').value = 0;
  playing = true;
  lastFrame = performance.now();
  setPlayIcon(true);
  $('play').setAttribute('aria-label', '暂停回放');
  animation = requestAnimationFrame(tick);
});

$('timeline').addEventListener('input', () => { pause(); drawChart(); });

for (const [id, value] of [['weight-chart', 'w'], ['flow-chart', 'f']]) {
  $(id).addEventListener('click', () => {
    metric = value;
    $('weight-chart').setAttribute('aria-pressed', String(value === 'w'));
    $('flow-chart').setAttribute('aria-pressed', String(value === 'f'));
    drawChart();
  });
}
if ($('compare-chart')) {
  $('compare-chart').addEventListener('click', () => {
    showGhostCurve = !showGhostCurve;
    drawChart();
  });
}

function clearCommentPhoto() {
  pendingCommentPhoto = null;
  $('comment-file').value = '';
  $('comment-preview').hidden = true;
  $('comment-photo-btn').classList.remove('has-photo');
}

$('comment-photo-btn').addEventListener('click', () => { $('comment-file').value = ''; $('comment-file').click(); });
$('comment-preview-clear').addEventListener('click', clearCommentPhoto);
$('comment-file').addEventListener('change', async () => {
  const file = $('comment-file').files[0];
  if (!file) return;
  $('comment-photo-btn').disabled = true;
  try {
    pendingCommentPhoto = await compressImage(file);
    $('comment-preview-img').src = pendingCommentPhoto;
    $('comment-preview').hidden = false;
    $('comment-photo-btn').classList.add('has-photo');
  } catch (err) {
    clearCommentPhoto();
    toast(err.message);
  } finally {
    $('comment-photo-btn').disabled = false;
  }
});

$('comment-form').addEventListener('submit', async e => {
  e.preventDefault();
  if (!current) return;
  const author = guestInfo.custom ? guestInfo.name : '';
  const content = $('comment-content').value.trim();
  if (!content && !pendingCommentPhoto) { toast('写一句感受或拍一张粉层照片'); return; }
  const btn = $('comment-submit'), id = current.id;
  btn.disabled = true;
  const payload = {author, content};
  if (pendingCommentPhoto) payload.image_data = pendingCommentPhoto;
  const prevIds = new Set((current.comments || []).map(c => c.id));
  try {
    const data = normalizeDetail(await api(`/api/brews/${id}/comments?compact=1`, payload));
    for (const c of (data.comments || [])) if (!prevIds.has(c.id)) rememberMyComment(c.id);
    $('comment-content').value = '';
    clearCommentPhoto();
    if (detailIsPending(data)) {
      detailCache.delete(id);
      pollDelayMs = 3000;
      schedulePoll();
    } else {
      detailCache.set(id, data);
    }
    if (current.id === id) setDetail(data, false);
    brews = brews.map(b => b.id === id ? {...b, comment_count: data.comment_count} : b);
    renderList();
    toast(detailIsPending(data) ? (payload.image_data ? '照片已上传，Leon 正在看粉层并画方向图...' : '已记录感受，Leon 正在回复...') : '已记录品鉴感受');
  } catch (error) { toast(error.message); }
  finally { btn.disabled = false; }
});

$('notes-form').addEventListener('input', () => { dirty = true; $('save-state').textContent = '未保存'; });
$('notes-form').addEventListener('submit', async e => {
  e.preventDefault();
  if (!current) return;
  const button = $('save'), id = current.id;
  button.disabled = true;
  const beanIdVal = $('bean-select').value ? Number($('bean-select').value) : null;
  const picked = beanIdVal ? beanList.find(b => b.id === beanIdVal) : null;
  const beanName = picked ? picked.name : (current.bean_id ? '' : (current.bean || ''));
  try {
    const data = normalizeDetail(await api(`/api/brews/${id}?compact=1`, {
      bean_id: beanIdVal,
      bean: beanName,
      notes: $('notes').value,
      dose_g: $('dose').value === '' ? null : Number($('dose').value),
      temp_c: $('temp').value === '' ? null : Number($('temp').value),
    }));
    detailCache.set(id, data);
    if (current.id === id) { dirty = false; setDetail(data, false); $('save-state').textContent = '已保存'; }
    brews = brews.map(b => b.id === id ? {...b, bean: data.bean, bean_id: data.bean_id, dose_g: data.dose_g, temp_c: data.temp_c, notes: data.notes} : b);
    renderList();
    lastVersions.beans = '';
    pollStatus();
    toast('参数已保存');
  } catch (error) { $('save-state').textContent = '保存失败'; toast(error.message); }
  finally { button.disabled = false; }
});

$('like').addEventListener('click', async () => {
  if (!current) return;
  const button = $('like'), id = current.id;
  button.disabled = true;
  try {
    const data = normalizeDetail(await api(`/api/brews/${id}?compact=1`, {liked: !current.liked}));
    detailCache.set(id, data);
    if (current.id === id) setDetail(data, false);
    brews = brews.map(b => b.id === id ? {...b, liked: data.liked} : b);
    renderList();
    toast(data.liked ? '已标好喝' : '已取消标记');
  } catch (error) { toast(error.message); }
  finally { button.disabled = false; }
});

window.addEventListener('beforeunload', e => { if (dirty) { e.preventDefault(); e.returnValue = ''; } });
document.addEventListener('visibilitychange', () => { if (document.hidden) pause(); else pollStatus(); });
window.addEventListener('resize', () => { if (current) drawChart(); });
