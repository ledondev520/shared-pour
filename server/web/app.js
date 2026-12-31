'use strict';
let sharePosterPromise = null, shareWarmTimer = 0;
let myCommentIds = new Set((() => { try { return JSON.parse(localStorage.getItem(MY_COMMENTS_KEY) || '[]'); } catch { return []; } })());
let guestInfo = {client_id: (() => { try { return localStorage.getItem(GUEST_ID_KEY) || ''; } catch { return ''; } })(), name: '咖友', custom: false, ip_name: '咖友', claimable_ip_count: 0};

function rememberMyComment(id) {
  if (!id || id < 0) return;
  myCommentIds.add(id);
  try { localStorage.setItem(MY_COMMENTS_KEY, JSON.stringify([...myCommentIds].slice(-200))); } catch {}
}
function canDeleteComment(c) {
  if (!c || c._optimistic) return false;
  if (typeof currentSpace !== 'undefined' && currentSpace?.is_main) {
    return Boolean(!currentSpace.has_lock || currentSpace.is_owner);
  }
  if (c.is_mine || myCommentIds.has(c.id)) return true;
  if (typeof isCurrentSpaceReadOnly === 'function' && isCurrentSpaceReadOnly()) return false;
  let saved = '';
  try { saved = (localStorage.getItem(AUTHOR_KEY) || '').trim(); } catch {}
  const mine = new Set([guestInfo.name, saved, guestName].filter(Boolean));
  return Boolean(c.author && mine.has(c.author));
}

let brews = [], beanList = [], current = null, lastStatus = null;
let view = 'all', metric = 'w', showPractice = false;
let dirty = false, playing = false, animation = 0, lastFrame = 0;
let guestName = '咖友', lastVersions = {brews: '', beans: '', latte: ''}, pendingCommentPhoto = null;
let cachedAdvisor = null, selectSeq = 0, likeSeq = 0;
let activeThreadReply = {brewId: null, parentId: null, draft: '', photo: null};
const expandedThreads = new Set();
const _initParams = new URLSearchParams(location.search);
let initialBrewId = Number(_initParams.get('brew')) > 0 ? Number(_initParams.get('brew')) : null;
let pendingScrollTasting = location.hash === '#tasting' || _initParams.get('view') === 'tasting';
const mobileMq = window.matchMedia('(max-width: 760px)');
let lastDeskListSig = '', lastSheetListSig = '', lastCommentsSig = '';
let lastDeskSelectedId = null, lastSheetSelectedId = null;
let _resizeRaf = 0;

function showLogin() { abortActivePoll(); pause(); $('login').hidden = false; $('app').hidden = true; }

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

function visibleBrews() {
  return brews.filter(b => showPractice || !b.practice);
}

function buildRecordButton(b, isSheet) {
  const selected = current?.id === b.id;
  if (isSheet) {
    const row = element('button', 'sheet-row' + (selected ? ' selected' : ''));
    row.type = 'button'; row.setAttribute('aria-pressed', String(selected)); row.dataset.brewId = b.id;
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
    row.addEventListener('pointerdown', () => prefetchBrew(b.id), {passive: true});
    row.addEventListener('click', () => { closeBrewSheet(); selectBrew(b.id); });
    return row;
  }

  const button = element('button', 'record' + (selected ? ' selected' : ''));
  button.type = 'button'; button.setAttribute('aria-pressed', String(selected)); button.dataset.brewId = b.id;
  const mainRow = element('div', 'record-row-main');
  mainRow.append(element('h3', '', b.bean || `手冲 ${String(b.id).padStart(2, '0')}`));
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
    mainRow.append(badges);
  }
  const subRow = element('div', 'record-row-sub');
  const leftMeta = document.createElement('span');
  if (b.status === 'running') leftMeta.append(element('span', 'record-tag', '冲煮中'));
  else if (b.practice) leftMeta.append(element('span', 'record-tag', '练习'));
  else if (b.status === 'interrupted') leftMeta.append(element('span', 'record-tag', '中断'));
  leftMeta.append(document.createTextNode(date(b.started_ms)));
  const nums = element('span', 'record-nums', `${grams(b.final_cg)}g · ${duration(b.duration_ms)}`);
  subRow.append(leftMeta, nums);
  button.append(mainRow, subRow);
  button.addEventListener('pointerenter', () => prefetchBrew(b.id), {passive: true});
  button.addEventListener('pointerdown', () => prefetchBrew(b.id), {passive: true});
  button.addEventListener('click', () => selectBrew(b.id));
  return button;
}

function updateSelectedRowIn(container, prevId, nextId) {
  if (!container) return;
  if (prevId != null && prevId !== nextId) {
    const oldEl = container.querySelector(`[data-brew-id="${prevId}"]`);
    if (oldEl) { oldEl.classList.remove('selected'); oldEl.setAttribute('aria-pressed', 'false'); }
  }
  if (nextId != null) {
    const newEl = container.querySelector(`[data-brew-id="${nextId}"]`);
    if (newEl) { newEl.classList.add('selected'); newEl.setAttribute('aria-pressed', 'true'); }
  }
}

function computeListSig(filtered) {
  return `${showPractice ? 1 : 0}|` + filtered.map(b =>
    `${b.id}:${b.bean || ''}:${b.final_cg}:${b.duration_ms}:${b.status}:${b.trimmed ? 1 : 0}:${b.practice ? 1 : 0}:${b.liked ? 1 : 0}:${b.comment_count || 0}:${b.dose_g ?? ''}:${b.temp_c ?? ''}`
  ).join(',');
}

function renderList(forceSheet = false) {
  const practiceCount = brews.filter(b => b.practice).length;
  const filtered = visibleBrews();
  $('toggle-practice').hidden = practiceCount === 0;
  $('sheet-practice-toggle').hidden = practiceCount === 0;
  if (practiceCount > 0) {
    $('toggle-practice').textContent = showPractice ? '隐藏练习' : `+${practiceCount} 练习`;
    $('sheet-practice-toggle').textContent = showPractice ? '隐藏练习' : `短练习 (${practiceCount})`;
  }
  const isEmpty = filtered.length === 0;
  $('empty').hidden = !isEmpty;
  document.body.classList.toggle('is-empty-brews', isEmpty);
  if ($('record-column')) $('record-column').hidden = view !== 'all' || isEmpty;
  if (isEmpty) $('detail').hidden = true;
  if (typeof refreshEmptyFeaturedBeans === 'function') refreshEmptyFeaturedBeans();

  const sig = computeListSig(filtered);
  const nextId = current?.id ?? null;

  if (!mobileMq.matches) {
    const list = $('brew-list');
    if (sig !== lastDeskListSig) {
      const prevScroll = list.scrollTop;
      const frag = document.createDocumentFragment();
      for (const b of filtered) frag.append(buildRecordButton(b, false));
      list.replaceChildren(frag);
      list.scrollTop = prevScroll;
      lastDeskListSig = sig;
      lastDeskSelectedId = nextId;
    } else if (lastDeskSelectedId !== nextId) {
      updateSelectedRowIn(list, lastDeskSelectedId, nextId);
      lastDeskSelectedId = nextId;
    }
  }

  const sheetOpen = forceSheet || !$('brew-sheet').hidden;
  if (sheetOpen) {
    const sheetList = $('sheet-list');
    if (sig !== lastSheetListSig) {
      const prevScroll = sheetList.scrollTop;
      const frag = document.createDocumentFragment();
      for (const b of filtered) frag.append(buildRecordButton(b, true));
      sheetList.replaceChildren(frag);
      sheetList.scrollTop = prevScroll;
      lastSheetListSig = sig;
      lastSheetSelectedId = nextId;
    } else if (lastSheetSelectedId !== nextId) {
      updateSelectedRowIn(sheetList, lastSheetSelectedId, nextId);
      lastSheetSelectedId = nextId;
    }
  }

  if (current) {
    const cntTag = filtered.length > 1 ? ` · 共${filtered.length}杯` : '';
    $('picker-label').textContent = `${date(current.started_ms).slice(0, 5)} · ${current.bean || '手冲 ' + String(current.id).padStart(2, '0')}${cntTag}`;
  } else {
    $('picker-label').textContent = filtered.length ? '选记录' : '暂无记录';
  }
}

mobileMq.addEventListener?.('change', () => renderList());

for (const id of ['toggle-practice', 'sheet-practice-toggle']) {
  $(id).addEventListener('click', () => { showPractice = !showPractice; renderList(!$('brew-sheet').hidden); });
}

function closeBrewSheet() {
  const bd = $('brew-sheet');
  if (!bd) return;
  bd.querySelector('.sheet')?.classList.remove('sheet-expanded');
  bd.hidden = true;
}

$('brew-picker-btn').addEventListener('click', () => {
  renderList(true);
  $('brew-sheet').hidden = false;
  if (typeof wakeAndSync === 'function' && (Date.now() - lastPollAt) > 2500) wakeAndSync({forceAbort: true});
  const uncached = visibleBrews().map(b => b.id).filter(id => id !== current?.id && !detailCache.has(id)).slice(0, 6);
  if (uncached.length) prefetchBrewsBatch(uncached, api, normalizeDetail, detailIsPending);
});
$('sheet-close').addEventListener('click', closeBrewSheet);
$('brew-sheet').addEventListener('click', e => { if (e.target === $('brew-sheet')) closeBrewSheet(); });

function setView(next) {
  const changed = view !== next;
  view = next;
  document.body.classList.toggle('view-all', next === 'all');
  document.body.classList.toggle('view-latte', next === 'latte');
  document.body.classList.toggle('view-beans', next === 'beans');
  document.querySelectorAll('.tab').forEach(b => {
    const selected = b.dataset.view === next;
    b.classList.toggle('selected', selected);
    b.setAttribute('aria-pressed', String(selected));
  });
  $('records-view').hidden = next !== 'all';
  if ($('latte-view')) $('latte-view').hidden = next !== 'latte';
  $('beans-view').hidden = next !== 'beans';
  if ($('record-column')) $('record-column').hidden = next !== 'all' || visibleBrews().length === 0;
  if (changed) window.scrollTo(0, 0);
  if (next === 'beans') { pause(); renderBeans(); }
  else if (next === 'latte') { pause(); if (typeof renderLatteWall === 'function') renderLatteWall(); }
  else {
    renderList();
    const vis = visibleBrews();
    if (vis.length && (!current || !vis.some(b => b.id === current.id))) selectBrew(vis[0].id);
    else drawChart(false);
  }
}

document.querySelectorAll('.tab').forEach(b => {
  b.addEventListener('click', () => setView(b.dataset.view));
  if (b.dataset.view === 'beans') {
    const warm = () => { if (typeof warmBeanThumbs === 'function') warmBeanThumbs(); };
    b.addEventListener('pointerdown', warm, {passive: true});
    b.addEventListener('pointerenter', warm, {passive: true});
  }
});
$('active-bean-bar').addEventListener('click', () => setView('beans'));
$('desk-bean-bar').addEventListener('click', () => setView('beans'));
if ($('empty-scan-btn')) {
  $('empty-scan-btn').addEventListener('click', () => {
    if (typeof openBeanCardScanner === 'function') openBeanCardScanner('home_empty');
    else $('bean-scan-btn')?.click();
  });
}
if ($('empty-latte-btn')) $('empty-latte-btn').addEventListener('click', () => setView('latte'));
if ($('hero-tasting-btn')) {
  $('hero-tasting-btn').addEventListener('click', () => {
    if (typeof applyBrewRole === 'function') applyBrewRole('taster', true);
    requestAnimationFrame(() => $('tasting-section')?.scrollIntoView({behavior: 'smooth', block: 'start'}));
  });
}

function renderBeanSelect(selectedId, fallbackName = '') {
  if (typeof populateBeanSelectEl === 'function') {
    populateBeanSelectEl($('bean-select'), selectedId, fallbackName);
    return;
  }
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
    opt.textContent = (b.active ? '[在喝] ' : '') + b.name;
    sel.append(opt);
  }
  sel.value = selectedId ? String(selectedId) : '';
}

let _quickSaveTimer = 0, _paramRetryTimer = 0, _paramRetryAttempt = 0;
function _scheduleAutoSaveRetry(expectedId) {
  clearTimeout(_paramRetryTimer);
  const delays = [1500, 3500, 8000, 15000, 25000];
  if (_paramRetryAttempt >= delays.length) return;
  const waitMs = delays[_paramRetryAttempt++];
  _paramRetryTimer = setTimeout(() => {
    if (dirty && current && !current._partial && current.id === expectedId) {
      saveCurrentBrewParams(true);
    }
  }, waitMs);
}
function onQuickParamChanged(field) {
  if (!current || current._partial) return;
  dirty = true;
  _paramRetryAttempt = 0;
  clearTimeout(_paramRetryTimer);
  if ($('save-state')) $('save-state').textContent = '保存中...';
  if (field === 'bean' || field === 'dose' || field === 'temp' || field === 'grind') {
    const id = Number($('bean-select')?.value || 0);
    if (typeof syncBeanParamHints === 'function') {
      syncBeanParamHints(id);
    } else if (field === 'bean') {
      const found = beanList.find(b => b.id === id);
      if (found && !$('dose').value && found.recipe?.dose_g) {
        $('dose').placeholder = String(found.recipe.dose_g);
      }
    }
  }
  clearTimeout(_quickSaveTimer);
  _quickSaveTimer = setTimeout(() => {
    if (dirty && current && !current._partial) saveCurrentBrewParams(true);
  }, field === 'bean' ? 120 : 520);
}

$('bean-select').addEventListener('change', () => onQuickParamChanged('bean'));

function renderActiveBeanPills(ab) {
  const shortName = ab ? ab.name.split(/[·\s]/)[0] : '';
  const readOnly = typeof isCurrentSpaceReadOnly === 'function' && isCurrentSpaceReadOnly();
  const emptyText = readOnly ? '暂无豆子' : '拍豆卡';
  const mobileLabel = ab ? `在喝 · ${shortName}${ab.remaining_g != null ? ` · 剩${ab.remaining_g}g` : ''}` : emptyText;
  const deskLabel = ab ? `${ab.name}${ab.remaining_g != null ? ` · 剩 ${ab.remaining_g}g` : ''}` : emptyText;
  const mobBar = $('active-bean-bar');
  if (mobBar) mobBar.classList.toggle('empty-bean', !ab);
  $('active-bean-label').textContent = mobileLabel;
  const deskBar = $('desk-bean-bar');
  deskBar.hidden = false;
  deskBar.classList.toggle('empty-bean', !ab);
  $('desk-bean-label').textContent = deskLabel;
}

function renderStatus(data, staleOffsetMs = 0) {
  if (!data) return;
  lastStatus = data;
  const last = data.latest;
  const age = last ? Math.max(0, (data.now_ms - last.received_ms + (staleOffsetMs || 0)) / 1000) : Infinity;
  const online = age < 20;
  const isLive = Boolean(online || data.running_brew_id || data.pending_dose);
  const isPersonal = Boolean(data.space && !data.space.is_main);
  const bleOn = typeof bleState !== 'undefined' && bleState.connected;
  $('connection').classList.toggle('online', online || bleOn);
  $('connection').hidden = (isPersonal && !bleOn) || !(online || bleOn);
  $('connection-text').textContent = online ? `在线 · ${last.battery_pct ?? '—'}%` : (bleOn ? '蓝牙秤已连' : '秤待机');

  const wt = last ? grams(last.weight_cg) : '—';
  const tm = last ? duration(last.timer_ms) : '—';
  const pd = data.pending_dose && !data.running_brew_id ? ` · 已识粉 ${data.pending_dose.g}g` : '';
  const hint = (isLive ? formatAgo(age, online) : '待机') + pd;
  $('live-weight').textContent = wt; $('live-timer').textContent = tm; $('live-hint').textContent = hint;
  $('desk-live-weight').textContent = wt; $('desk-live-timer').textContent = tm; $('desk-live-hint').textContent = hint;
  if ($('desk-live')) {
    $('desk-live').classList.toggle('is-live', isLive);
    $('desk-live').hidden = false;
  }
  if ($('desk-live-nums')) $('desk-live-nums').hidden = !isLive;
  if ($('desk-live-idle')) $('desk-live-idle').hidden = isLive;
  $('live-banner').hidden = !(online || data.running_brew_id);

  $('total-count').textContent = data.stats?.total || 0;
  $('bean-count').textContent = data.stats?.beans || 0;
  if ($('latte-count')) $('latte-count').textContent = data.stats?.latte || 0;
  if (typeof latteAiEnabled !== 'undefined') latteAiEnabled = Boolean(data.latte_ai_enabled);
  if (data.guest && typeof applyGuestProfile === 'function') applyGuestProfile(data.guest);
  else if (data.guest_name) {
    guestName = data.guest_name;
    if ($('guest-label')) $('guest-label').textContent = guestName;
  }
  renderActiveBeanPills(data.active_bean);
  if (typeof applySpaceStatus === 'function') applySpaceStatus(data);
  if (typeof applyStationMode === 'function') applyStationMode(data);
  pollDelayMs = (online || data.running_brew_id || data.pending_ai || detailIsPending(current)) ? 1200 : 25000;
}

function paintBrewSummaryPlaceholder(b) {
  current = {...b, points: [], comments: [], ai_review: null, _partial: true};
  $('detail').hidden = false;
  updateDetailHeader(current);
  if (typeof renderHeroTaste === 'function') renderHeroTaste(current);
  if (typeof renderHeroCoaching === 'function') renderHeroCoaching(current);
  $('quality').hidden = true;
  renderList();
}

async function selectBrew(id) {
  const bid = Number(id);
  if (dirty && bid !== current?.id) {
    clearTimeout(_quickSaveTimer);
    saveCurrentBrewParams(true);
  }
  const seq = ++selectSeq;
  try {
    let data = lruGetDetail(bid);
    if (!data) {
      const persisted = await readPersistedDetail(bid);
      if (seq !== selectSeq) return;
      const summary = brews.find(b => b.id === bid);
      if (persisted && !detailIsPending(persisted) && (!summary || !summary.ver || !persisted.ver || String(summary.ver) === String(persisted.ver))) {
        data = normalizeDetail(persisted);
        lruSetDetail(bid, data);
      } else if (summary) {
        pause(); dirty = false; paintBrewSummaryPlaceholder(summary);
      }
    }
    if (!data) {
      data = await dedupFetchDetail(bid, k => api(`/api/brews/${k}?compact=1&no_bean_card=1`).then(normalizeDetail));
      if (seq !== selectSeq) return;
      if (!detailIsPending(data)) cacheDetail(data, true);
      else lruSetDetail(bid, data);
    }
    pause(); dirty = false;
    setDetail(data, true);
    renderList();
    persistCurrentSnapshot();
    const topId = (brews.find(b => !b.practice) || brews[0])?.id;
    try { history.replaceState(null, '', bid === topId ? location.pathname : `?brew=${bid}`); } catch {}
    scheduleIdleBrewPrefetch();
  } catch (error) {
    if (seq === selectSeq) toast(error.message);
  }
}

function scheduleShareWarm(brew) {
  if (!brew || brew.practice || brew.status === 'running') return;
  clearTimeout(shareWarmTimer);
  const doWarm = () => {
    const bInfo = resolveBeanForBrew(brew);
    const artUrl = bInfo?.has_art ? (bInfo.art_url || '') : (bInfo?.has_image ? (bInfo.image_url || '') : '');
    if (artUrl) warmImageUrl(artUrl);
    loadSharePoster().then(() => {
      if (typeof warmSharePosterImage === 'function' && bInfo) warmSharePosterImage(bInfo);
    }).catch(() => {});
  };
  const arm = () => { shareWarmTimer = setTimeout(() => runWhenIdle(doWarm, 1800), 1200); };
  if (document.readyState === 'complete') arm();
  else window.addEventListener('load', arm, {once: true});
}

function loadSharePoster() {
  if (typeof openBrewShareSheet === 'function') return Promise.resolve();
  if (sharePosterPromise) return sharePosterPromise;
  const src = document.body?.dataset?.posterSrc || 'share_poster.js';
  sharePosterPromise = new Promise((resolve, reject) => {
    const s = document.createElement('script');
    s.src = src; s.async = true;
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

function prewarmCurrentSharePoster() {
  if (!current || current._partial || current.practice || current.status === 'running') return;
  const target = current, linkedBean = resolveBeanForBrew(target);
  loadSharePoster().then(() => { if (typeof prewarmSharePoster === 'function') prewarmSharePoster(target, linkedBean); }).catch(() => {});
}
$('brew-share-btn').addEventListener('pointerdown', prewarmCurrentSharePoster, {passive: true});
$('brew-share-btn').addEventListener('pointerenter', prewarmCurrentSharePoster, {passive: true});

$('brew-share-btn').addEventListener('click', async () => {
  if (!current || current._partial) return;
  const brewSnap = current, bd = $('share-sheet-backdrop');
  const needsLoad = typeof openBrewShareSheet !== 'function';
  if (needsLoad && bd) {
    bd.hidden = false; bd.setAttribute('aria-hidden', 'false');
    if ($('share-poster-img')) $('share-poster-img').hidden = true;
    if ($('share-poster-loading')) $('share-poster-loading').hidden = false;
  }
  try { await loadSharePoster(); }
  catch (err) {
    if (bd) { bd.hidden = true; bd.setAttribute('aria-hidden', 'true'); }
    toast(err?.message || '图卡组件加载失败');
    return;
  }
  if ((needsLoad && bd && bd.hidden) || typeof openBrewShareSheet !== 'function') return;
  const target = (current && current.id === brewSnap.id) ? current : brewSnap;
  openBrewShareSheet(target, resolveBeanForBrew(target), {
    fetchShareCard: async (bid, force) => {
      const card = await api(`/api/brews/${bid}/share-card`, force ? {force: true} : {});
      if (current && current.id === bid) { current.share_card = card; cacheDetail(current, true); }
      return card;
    },
  });
});

function mergeLiteCommentsResponse(id, res) {
  if (!res) return null;
  if (res._versions) applyReturnedVersions(res._versions);
  if (res.versions) applyReturnedVersions(res.versions);
  const target = (current && current.id === id) ? current : lruGetDetail(id);
  if (!target) return res.points_packed || res.points ? normalizeDetail(res) : null;
  if (res.points_packed || res.points) return normalizeDetail(res);
  return {
    ...target,
    comments: Array.isArray(res.comments) ? res.comments : target.comments,
    comment_count: res.comment_count != null ? res.comment_count : (Array.isArray(res.comments) ? res.comments.length : target.comment_count),
    sensory_summary: res.sensory_summary !== undefined ? res.sensory_summary : target.sensory_summary,
    share_card: res.share_card !== undefined ? res.share_card : target.share_card,
    ver: res.ver || target.ver,
  };
}

function updateAiRerunStale(data) {
  const rerun = $('ai-rerun'), rv = data?.ai_review;
  if (!rerun || !rv || rerun.hidden || rv.status !== 'ready') return;
  const revAt = Number(rv.updated_ms || 0);
  const hasNewComment = (data.comments || []).some(c => Number(c.created_ms || 0) > revAt);
  const changed = typeof _tasteChangedBrews !== 'undefined' && _tasteChangedBrews.has(data.id);
  rerun.classList.toggle('stale', Boolean(hasNewComment || changed));
}

async function deleteBrewComment(commentId, replyCount) {
  if (!current) return;
  const msg = replyCount > 0 ? `确定删除这条评论吗？下面的 ${replyCount} 条回复也会一并删除。` : '确定删除这条评论吗？';
  if (!confirm(msg)) return;
  const id = current.id;
  const prevComments = [...(current.comments || [])];
  const prevCount = current.comment_count || prevComments.length;
  const nextComments = prevComments.filter(c => c.id !== commentId && c.parent_id !== commentId);
  current.comments = nextComments; current.comment_count = nextComments.length;
  if (activeThreadReply.parentId === commentId) activeThreadReply = {brewId: id, parentId: null, draft: '', photo: null};
  brews = brews.map(b => b.id === id ? {...b, comment_count: nextComments.length} : b);
  lastCommentsSig = ''; renderComments(nextComments); renderList();
  toast('已删除评论');
  beginMutation();
  try {
    const raw = await api(`/api/brews/${id}/comments/${commentId}/delete?compact=1&lite=1`, {});
    const merged = mergeLiteCommentsResponse(id, raw);
    if (merged) {
      if (!detailIsPending(merged)) cacheDetail(merged, true);
      if (current && current.id === id) { current = merged; lastCommentsSig = ''; renderComments(current.comments); if (typeof renderBrewSensorySummary === 'function') renderBrewSensorySummary(current.sensory_summary); updateAiRerunStale(current); }
      brews = brews.map(b => b.id === id ? {...b, comment_count: merged.comment_count, ver: merged.ver || b.ver} : b);
      renderList(); persistCurrentSnapshot();
    }
  } catch (err) {
    if (current && current.id === id) { current.comments = prevComments; current.comment_count = prevCount; lastCommentsSig = ''; renderComments(prevComments); }
    brews = brews.map(b => b.id === id ? {...b, comment_count: prevCount} : b);
    renderList(); toast(err.message);
  } finally {
    endMutation();
  }
}

function appendCommentBody(box, c, replyCount = 0) {
  const meta = element('div', 'comment-meta');
  const authorWrap = document.createElement('span');
  authorWrap.append(element('span', 'comment-author', c.author || '咖友'));
  if (c.taste_label) authorWrap.append(element('span', 'comment-taste', c.taste_label));
  if (c.grind_eval) authorWrap.append(element('span', 'comment-grind-pill', `粉床判研 · ${c.grind_eval}`));
  const rightMeta = element('span', 'comment-meta-right');
  rightMeta.append(element('span', '', c._optimistic ? '发送中...' : date(c.created_ms)));
  if (canDeleteComment(c)) {
    const del = element('button', 'comment-del-btn');
    del.type = 'button'; del.setAttribute('aria-label', '删除评论'); del.title = '删除评论';
    del.append(svgIcon('trash', false));
    del.addEventListener('click', () => deleteBrewComment(c.id, replyCount));
    rightMeta.append(del);
  }
  meta.append(authorWrap, rightMeta);
  box.append(meta);
  if (c.sensory && typeof appendCommentSensory === 'function') appendCommentSensory(box, c.sensory, c);
  if (c.content) box.append(element('p', 'comment-body', c.content));
  renderCommentMedia(box, c);
}

function buildBedWipeComparator(origUrl, guideUrl, pair) {
  const stage = element('div', 'bed-wipe-stage');
  const baseImg = element('img', 'bed-wipe-img');
  baseImg.src = guideUrl;
  baseImg.alt = pair.caption || '注水方向图';
  baseImg.loading = 'lazy';
  baseImg.decoding = 'async';
  baseImg.draggable = false;

  const topWrap = element('div', 'bed-wipe-top');
  const topImg = element('img', 'bed-wipe-img');
  topImg.src = origUrl;
  topImg.alt = '冲煮后粉层原图';
  topImg.loading = 'lazy';
  topImg.decoding = 'async';
  topImg.draggable = false;
  topWrap.append(topImg);

  const leftTag = element('span', 'latte-score-badge latte-curtain-tag-l bed-wipe-tag', '粉床原图');
  const rightTag = element('span', 'latte-score-badge latte-curtain-tag-r bed-wipe-tag', '注水导图');

  const divider = element('div', 'latte-curtain-divider');
  const knob = element('button', 'latte-curtain-knob', '◂▸');
  knob.type = 'button';
  knob.setAttribute('role', 'slider');
  knob.setAttribute('aria-label', '拖动对比粉床原图与注水导图');
  knob.setAttribute('aria-valuemin', '5');
  knob.setAttribute('aria-valuemax', '95');
  divider.append(knob);

  let pct = 50;
  const apply = next => {
    pct = Math.max(5, Math.min(95, Math.round(next)));
    topWrap.style.clipPath = `inset(0 ${100 - pct}% 0 0)`;
    divider.style.left = `${pct}%`;
    knob.setAttribute('aria-valuenow', String(pct));
  };
  apply(50);

  const updateAt = cx => {
    const rect = stage.getBoundingClientRect();
    if (!rect.width) return;
    apply(((cx - rect.left) / rect.width) * 100);
  };
  let dragging = false;
  stage.addEventListener('pointerdown', ev => {
    if (ev.button !== 0 && ev.pointerType === 'mouse') return;
    dragging = true;
    stage.setPointerCapture?.(ev.pointerId);
    updateAt(ev.clientX);
  });
  stage.addEventListener('pointermove', ev => {
    if (!dragging) return;
    updateAt(ev.clientX);
  });
  const endDrag = ev => {
    if (!dragging) return;
    dragging = false;
    stage.releasePointerCapture?.(ev.pointerId);
  };
  stage.addEventListener('pointerup', endDrag);
  stage.addEventListener('pointercancel', endDrag);
  knob.addEventListener('keydown', ev => {
    if (ev.key === 'ArrowLeft') { ev.preventDefault(); apply(pct - 5); }
    else if (ev.key === 'ArrowRight') { ev.preventDefault(); apply(pct + 5); }
  });

  stage.append(baseImg, topWrap, leftTag, rightTag, divider);
  return stage;
}

function renderCommentMedia(box, c) {
  const pair = {
    url: c.guide_url || c.image_url,
    caption: c.guide_url ? (c.guide_caption || '下一步注水方向图') : '冲煮后粉层原图',
    altUrl: c.guide_url && c.image_url ? c.image_url : null,
    altCaption: '粉床原图', toAlt: '看原图', toMain: '看方向图',
    leftLabel: '粉床原图', rightLabel: '注水导图',
  };
  const hasBothBedAndGuide = Boolean((c.image_url || c.image_thumb_url) && (c.guide_url || c.guide_thumb_url));
  if (!hasBothBedAndGuide && (c.image_url || c.image_thumb_url)) {
    const img = element('img', 'comment-photo');
    img.src = c.image_thumb_url || c.image_url; img.alt = '品鉴照片'; img.loading = 'lazy'; img.decoding = 'async';
    img.addEventListener('click', () => openPairLightbox(pair, Boolean(c.guide_url)));
    box.append(img);
  }
  if (c.ai_reply_status === 'pending') {
    const rp = element('div', 'comment-reply pending');
    rp.append(element('span', 'ai-spinner'), element('span', '', c.has_image ? 'Leon 正在看图与曲线...' : 'Leon 正在顺着聊回复...'));
    box.append(rp);
  } else if (c.ai_reply_status === 'error' && !c.ai_reply) {
    const rp = element('div', 'comment-reply');
    const head = element('div', 'comment-reply-head');
    head.append(svgIcon('spark', false), element('span', '', 'Leon 暂时没回复成功'));
    if (current && current.ai_enabled) {
      const retryBtn = element('button', 'quiet-btn copy-btn', '重试');
      retryBtn.type = 'button';
      retryBtn.addEventListener('click', async () => {
        if (!current) return;
        retryBtn.disabled = true;
        retryBtn.textContent = '重发中...';
        try {
          const res = await api(`/api/brews/${current.id}/comments/${c.id}/retry?lite=1`, {});
          if (res._versions) applyReturnedVersions(res._versions);
          if (current && Array.isArray(res.comments)) {
            current.comments = res.comments;
            lastCommentsSig = '';
            renderComments(current.comments, true);
            pollDelayMs = 1200;
            schedulePoll(400);
          }
        } catch (err) {
          toast(err.message || '重发失败，请稍后重试');
          retryBtn.disabled = false;
          retryBtn.textContent = '重试';
        }
      });
      head.append(retryBtn);
    }
    rp.append(head);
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
    } else if (c.guide_url || c.guide_thumb_url) {
      const fig = element('div', 'comment-guide');
      if (hasBothBedAndGuide) {
        fig.append(buildBedWipeComparator(c.image_thumb_url || c.image_url, c.guide_thumb_url || c.guide_url, pair));
      } else {
        const gimg = document.createElement('img');
        gimg.src = c.guide_thumb_url || c.guide_url; gimg.alt = c.guide_caption || '注水方向图'; gimg.loading = 'lazy'; gimg.decoding = 'async';
        gimg.addEventListener('click', () => openPairLightbox(pair, false));
        fig.append(gimg);
      }
      const foot = element('div', 'comment-guide-foot');
      foot.append(element('span', '', c.guide_caption || '拖动对比'));
      if (c.image_url) {
        const cmp = element('button', 'quiet-btn copy-btn', '全屏对照');
        cmp.type = 'button';
        cmp.addEventListener('click', () => openPairLightbox(pair, false, true));
        foot.append(cmp);
      }
      fig.append(foot);
      rp.append(fig);
    }
    box.append(rp);
  }
}

async function postOptimisticComment({parentId = null, content, photo, sensory = null, btn, onClear, onRestore, okToast, pendingToast}) {
  if (!current || current._partial) return;
  const id = current.id, author = guestInfo.custom ? guestInfo.name : '';
  const payload = parentId ? {parent_id: parentId, author, content} : {author, content};
  if (photo) payload.image_data = photo;
  if (sensory) payload.sensory = sensory;
  const prevComments = [...(current.comments || [])];
  const prevIds = new Set(prevComments.map(c => c.id));
  const tempId = -Date.now();
  const optimistic = {
    id: tempId, parent_id: parentId, author: guestInfo.name || guestName, content, sensory,
    created_ms: Date.now(), is_mine: true, has_image: Boolean(photo),
    image_url: photo || null, image_thumb_url: photo || null,
    ai_reply: '', ai_reply_status: current.ai_enabled ? 'pending' : 'idle',
    guide_status: 'idle', _optimistic: true,
  };
  onClear();
  current.comments = [...prevComments, optimistic];
  current.comment_count = current.comments.length;
  brews = brews.map(b => b.id === id ? {...b, comment_count: current.comment_count} : b);
  if (sensory && typeof renderBrewSensorySummary === 'function') renderBrewSensorySummary(current.sensory_summary);
  lastCommentsSig = ''; renderComments(current.comments); renderList();
  if (typeof syncGrindBedState === 'function') syncGrindBedState(current);
  if (typeof trackUxEvent === 'function') trackUxEvent('tasting_submit', [sensory ? 'sensory' : '', photo ? 'photo' : '', content ? 'text' : ''].filter(Boolean).join('+'));
  btn.disabled = true;
  beginMutation();
  let resumeDelay;
  try {
    const raw = await api(`/api/brews/${id}/comments?compact=1&lite=1`, payload);
    const merged = mergeLiteCommentsResponse(id, raw);
    for (const c of (merged?.comments || [])) if (!prevIds.has(c.id)) rememberMyComment(c.id);
    if (merged) {
      if (detailIsPending(merged)) { lruSetDetail(id, merged); pollDelayMs = 1200; resumeDelay = 350; }
      else cacheDetail(merged, true);
      if (current && current.id === id) {
        current = merged; lastCommentsSig = ''; renderComments(current.comments);
        if (typeof renderBrewSensorySummary === 'function') renderBrewSensorySummary(current.sensory_summary);
        if (typeof syncGrindBedState === 'function') syncGrindBedState(current);
        updateAiRerunStale(current);
      }
      if (sensory) { lastVersions.beans = ''; if (typeof markBeansDirty === 'function') markBeansDirty(); if (resumeDelay == null) resumeDelay = 120; }
      brews = brews.map(b => b.id === id ? {...b, comment_count: merged.comment_count, ver: merged.ver || b.ver} : b);
      renderList(); persistCurrentSnapshot();
      toast(detailIsPending(merged) ? pendingToast : okToast);
    }
  } catch (err) {
    if (current && current.id === id) {
      current.comments = current.comments.filter(c => c.id !== tempId);
      current.comment_count = current.comments.length;
      onRestore();
      lastCommentsSig = ''; renderComments(current.comments);
      if (typeof syncGrindBedState === 'function') syncGrindBedState(current);
    }
    brews = brews.map(b => b.id === id ? {...b, comment_count: prevComments.length} : b);
    renderList(); toast(err.message);
  } finally {
    btn.disabled = false;
    endMutation(resumeDelay);
  }
}

async function submitThreadReply(parentId, inputEl, sendBtn) {
  if (!current) return;
  const content = (inputEl.value || '').trim();
  const photo = activeThreadReply.parentId === parentId ? activeThreadReply.photo : null;
  if (!content && !photo) { toast('写一句接着聊或上传照片'); return; }
  const id = current.id;
  await postOptimisticComment({
    parentId, content, photo, btn: sendBtn,
    onClear: () => { expandedThreads.add(parentId); activeThreadReply = {brewId: id, parentId, draft: '', photo: null}; },
    onRestore: () => { activeThreadReply = {brewId: id, parentId, draft: content, photo}; },
    okToast: '已回复', pendingToast: '已发送，Leon 正在接着聊...',
  });
}

function computeCommentsSig(items) {
  const openKey = `${activeThreadReply.brewId || 0}:${activeThreadReply.parentId || 0}`;
  const expKey = [...expandedThreads].sort((a, b) => a - b).join(',');
  return `${current?.id || 0}|${guestName}|${openKey}|${expKey}|` + items.map(c =>
    `${c.id}:${c.parent_id || 0}:${c.author}:${c.content}:${c.taste_label || ''}:${c.sensory ? 1 : 0}:${c.ai_reply_status}:${(c.ai_reply || '').length}:${c.guide_status}:${c.guide_url || ''}:${c.image_thumb_url || c.image_url || ''}:${c._optimistic ? 1 : 0}`
  ).join(';');
}

let _replyVvCleanup = null;
function scrollReplyInputIntoView(inp) {
  if (!inp || !inp.isConnected) return;
  const adjust = (smooth) => {
    if (!inp.isConnected) return;
    const vv = window.visualViewport;
    const viewTop = vv ? vv.offsetTop : 0;
    const viewH = vv ? vv.height : window.innerHeight;
    const r = inp.getBoundingClientRect();
    const kbOpen = Boolean(vv && vv.height < window.innerHeight - 100);
    const bottomPad = (!kbOpen && window.innerWidth <= 760) ? 74 : 20;
    const safeTop = viewTop + 64;
    const safeBottom = viewTop + viewH - bottomPad;
    if (r.top < safeTop || r.bottom > safeBottom) {
      const targetTop = viewTop + Math.max(64, Math.round((viewH - r.height) * 0.52));
      const delta = r.top - targetTop;
      if (Math.abs(delta) > 4) {
        if (smooth) window.scrollBy({top: delta, behavior: 'smooth'});
        else window.scrollBy(0, delta);
      }
    }
  };
  requestAnimationFrame(() => adjust(true));
  if (_replyVvCleanup) { _replyVvCleanup(); _replyVvCleanup = null; }
  const vv = window.visualViewport;
  const onResize = () => { requestAnimationFrame(() => adjust(false)); };
  if (vv && typeof vv.addEventListener === 'function') {
    vv.addEventListener('resize', onResize);
  }
  const t1 = setTimeout(() => adjust(true), 280);
  const t2 = setTimeout(() => {
    if (_replyVvCleanup) { _replyVvCleanup(); _replyVvCleanup = null; }
  }, 750);
  _replyVvCleanup = () => {
    clearTimeout(t1);
    clearTimeout(t2);
    if (vv && typeof vv.removeEventListener === 'function') vv.removeEventListener('resize', onResize);
  };
}

function _setReplyToggleLabel(btn, open, replyCount) {
  if (!btn) return;
  btn.replaceChildren(
    svgIcon('comment', open),
    element('span', '', open ? '收起' : (replyCount ? `继续聊 (${replyCount})` : '回复')),
  );
}

function renderComments(comments, force = false, opts = null) {
  const items = comments || [];
  const sig = computeCommentsSig(items);
  if (!force && sig === lastCommentsSig) return;
  lastCommentsSig = sig;
  const prevEl = document.activeElement;
  const restoreFocus = Boolean(prevEl && prevEl.classList?.contains('thread-reply-input'));
  const selPos = restoreFocus ? prevEl.selectionStart : null;
  const list = $('comment-list');
  let anchorId = opts?.anchorCommentId != null ? String(opts.anchorCommentId) : null;
  let anchorTop = typeof opts?.anchorTop === 'number' ? opts.anchorTop : null;
  if (anchorId == null && restoreFocus && prevEl) {
    const prevCard = prevEl.closest?.('.comment-card[data-comment-id]');
    if (prevCard) {
      anchorId = prevCard.dataset.commentId;
      anchorTop = prevCard.getBoundingClientRect().top;
    }
  } else if (anchorId == null && list.childElementCount > 0 && window.scrollY > 100) {
    for (const el of list.children) {
      const cid = el.dataset?.commentId;
      if (!cid) continue;
      const r = el.getBoundingClientRect();
      if (r.top < window.innerHeight && r.bottom > 60) {
        anchorId = cid;
        anchorTop = r.top;
        break;
      }
    }
  }
  $('comment-count').textContent = String(items.length);
  if ($('hero-tasting-label')) $('hero-tasting-label').textContent = items.length ? `品鉴 ${items.length}` : '写品鉴';
  const tsum = $('taste-summary');
  if (tsum) {
    const tFrag = document.createDocumentFragment(), counts = {};
    for (const c of items) if (c.taste_label) counts[c.taste_label] = (counts[c.taste_label] || 0) + 1;
    for (const [lb, cnt] of Object.entries(counts)) tFrag.append(element('span', 'taste-pill', `${lb} ${cnt}`));
    tsum.replaceChildren(tFrag);
  }
  if (!items.length) {
    list.replaceChildren(element('p', 'comment-empty', '暂无品鉴记录'));
    return;
  }
  const rootIds = new Set(items.filter(c => !c.parent_id).map(c => c.id));
  const roots = [], byParent = new Map();
  for (const c of items) {
    if (c.parent_id && rootIds.has(c.parent_id)) {
      if (!byParent.has(c.parent_id)) byParent.set(c.parent_id, []);
      byParent.get(c.parent_id).push(c);
    } else roots.push(c);
  }
  const frag = document.createDocumentFragment();
  let focusInput = null;
  for (const root of roots) {
    const card = element('div', 'comment-card' + (root._optimistic ? ' optimistic' : ''));
    card.dataset.commentId = String(root.id);
    const replies = byParent.get(root.id) || [];
    const isOpen = activeThreadReply.brewId === current?.id && activeThreadReply.parentId === root.id;
    const hasPending = replies.some(r => r.ai_reply_status === 'pending' || r.guide_status === 'pending');
    const isExpanded = !replies.length || expandedThreads.has(root.id) || isOpen || hasPending;
    appendCommentBody(card, root, replies.length);
    if (replies.length) {
      if (isExpanded) {
        const thread = element('div', 'comment-thread');
        for (const r of replies) {
          const item = element('div', 'comment-thread-item' + (r._optimistic ? ' optimistic' : ''));
          appendCommentBody(item, r, 0);
          thread.append(item);
        }
        card.append(thread);
      } else if (typeof buildThreadFoldBar === 'function') card.append(buildThreadFoldBar(root.id, replies));
    }
    const foot = element('div', 'comment-foot');
    if (replies.length && isExpanded && !isOpen && !hasPending) {
      const collapseBtn = element('button', 'thread-toggle-btn thread-collapse-btn', `收起 ${replies.length} 条`);
      collapseBtn.type = 'button';
      collapseBtn.addEventListener('click', () => {
        const top = card.getBoundingClientRect().top;
        expandedThreads.delete(root.id);
        renderComments(current?.comments || [], true, {anchorCommentId: root.id, anchorTop: top});
      });
      foot.append(collapseBtn);
    }
    if (!root._optimistic) {
      const replyBtn = element('button', 'thread-toggle-btn');
      replyBtn.type = 'button';
      replyBtn.dataset.replyToggle = String(root.id);
      replyBtn.dataset.replyCount = String(replies.length);
      _setReplyToggleLabel(replyBtn, isOpen, replies.length);
      replyBtn.addEventListener('click', () => {
        const currentlyOpen = activeThreadReply.brewId === current?.id && activeThreadReply.parentId === root.id;
        const canMutateInPlace = (!replies.length || isExpanded) && !(currentlyOpen && replies.length && !hasPending);
        if (canMutateInPlace && typeof buildThreadReplyBox === 'function') {
          if (!currentlyOpen) expandedThreads.add(root.id);
          activeThreadReply = currentlyOpen
            ? {brewId: current?.id, parentId: null, draft: '', photo: null}
            : {brewId: current?.id, parentId: root.id, draft: '', photo: null};
          for (const existing of list.querySelectorAll('.thread-reply-wrap')) existing.remove();
          for (const btn of list.querySelectorAll('[data-reply-toggle]')) {
            const isTarget = btn === replyBtn && !currentlyOpen;
            _setReplyToggleLabel(btn, isTarget, Number(btn.dataset.replyCount) || 0);
          }
          if (!currentlyOpen) {
            card.querySelector('.thread-collapse-btn')?.remove();
            const built = buildThreadReplyBox(root.id);
            card.append(built.wrap);
            lastCommentsSig = computeCommentsSig(current?.comments || []);
            built.inp.focus({preventScroll: true});
            scrollReplyInputIntoView(built.inp);
          } else {
            lastCommentsSig = computeCommentsSig(current?.comments || []);
          }
          return;
        }
        const top = card.getBoundingClientRect().top;
        if (!currentlyOpen) expandedThreads.add(root.id);
        activeThreadReply = currentlyOpen
          ? {brewId: current?.id, parentId: null, draft: '', photo: null}
          : {brewId: current?.id, parentId: root.id, draft: '', photo: null};
        renderComments(current?.comments || [], true, {anchorCommentId: root.id, anchorTop: top});
        if (!currentlyOpen) {
          const inp = list.querySelector('.thread-reply-input');
          if (inp) {
            inp.focus({preventScroll: true});
            scrollReplyInputIntoView(inp);
          }
        }
      });
      foot.append(replyBtn);
    }
    card.append(foot);
    if (isOpen && typeof buildThreadReplyBox === 'function') {
      const built = buildThreadReplyBox(root.id);
      card.append(built.wrap);
      focusInput = built.inp;
    }
    frag.append(card);
  }
  list.replaceChildren(frag);
  if (anchorId != null && anchorTop != null) {
    const anchored = list.querySelector(`.comment-card[data-comment-id="${anchorId}"]`);
    if (anchored) {
      const delta = anchored.getBoundingClientRect().top - anchorTop;
      if (Math.abs(delta) > 1) window.scrollBy(0, delta);
    }
  }
  if (restoreFocus && focusInput) {
    focusInput.focus({preventScroll: true});
    if (selPos != null) try { focusInput.setSelectionRange(selPos, selPos); } catch {}
  }
}

function updateDetailHeader(data) {
  const detailEl = $('detail');
  if (detailEl) detailEl.classList.toggle('is-running', data.status === 'running');
  const kicker = $('brew-kicker');
  if (kicker) {
    kicker.className = 'hero-kicker';
    if (data.status === 'running') {
      kicker.textContent = '正在冲煮 · 实时同步';
      kicker.classList.add('live');
      kicker.hidden = false;
    } else if (data.status === 'interrupted') {
      kicker.textContent = '未完整收尾';
      kicker.classList.add('muted');
      kicker.hidden = false;
    } else if (data.practice) {
      kicker.textContent = '练习记录';
      kicker.classList.add('muted');
      kicker.hidden = false;
    } else {
      kicker.textContent = '';
      kicker.hidden = true;
    }
  }
  $('brew-title').textContent = data.bean || `手冲 ${String(data.id).padStart(2, '0')}`;
  const srcLabel = data.source === 'web_ble' ? '蓝牙直连' : (data.source === 'web_timer' ? '网页计时' : (data.source === 'manual' ? '手动补录' : ''));
  const paramsCardHidden = Boolean(
    (typeof isCurrentSpaceReadOnly === 'function' && isCurrentSpaceReadOnly())
    || (typeof brewRole !== 'undefined' && brewRole === 'taster')
  );
  const metaBits = [date(data.started_ms)];
  if (srcLabel) metaBits.push(srcLabel);
  if (paramsCardHidden) {
    if (data.dose_g) metaBits.push(`${data.dose_g}g粉`);
    if (data.temp_c) metaBits.push(`${data.temp_c}°C`);
    if (data.grind_eval) metaBits.push(`研磨 ${data.grind_eval}`);
  }
  $('brew-status').textContent = metaBits.join(' · ');
  const delBtn = $('brew-delete-btn');
  if (delBtn) delBtn.hidden = !(data.source && data.source !== 'scale');
  const chip = $('brew-bean-chip'), bc = resolveBeanForBrew(data);
  if (bc) {
    const parts = [bc.roast_level, bc.process, bc.notes].filter(Boolean);
    chip.hidden = !parts.length; chip.textContent = parts.join(' · ');
  } else chip.hidden = true;
  const hideShare = Boolean(data.practice || data.status === 'running');
  $('brew-share-btn').hidden = hideShare;
  $('like').setAttribute('aria-pressed', String(Boolean(data.liked)));
  $('like').title = data.liked ? '取消好喝标记' : '标记这杯好喝';
  const cnt = data.comment_count != null ? data.comment_count : (data.comments || []).length;
  if ($('hero-tasting-label')) $('hero-tasting-label').textContent = cnt ? `品鉴 ${cnt}` : '写品鉴';
  $('duration').textContent = duration(data.duration_ms);
  $('final-weight').textContent = grams(data.final_cg) + ' g';
  $('ratio').textContent = data.dose_g && data.final_cg > 0 ? '1 : ' + (data.final_cg / 100 / data.dose_g).toFixed(1) : '—';
  if (typeof updateParamsFoldSummary === 'function') updateParamsFoldSummary(data);
}

function setDetail(data, reset) {
  if (reset && activeThreadReply.brewId !== data.id) activeThreadReply = {brewId: data.id, parentId: null, draft: '', photo: null};
  current = data;
  $('detail').hidden = false;
  updateDetailHeader(data);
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
    $('temp').value = data.temp_c ?? 92;
    if (typeof setTempWheelValue === 'function') setTempWheelValue(data.temp_c, {smooth: false, notify: false});
    if ($('grind-eval')) $('grind-eval').value = data.grind_eval || '';
    if (typeof syncGrindRailUI === 'function') syncGrindRailUI(data.grind_eval || '');
    if (typeof syncBeanParamHints === 'function') syncBeanParamHints(data.bean_id);
    if (reset && typeof syncMobileParamsAutoOpen === 'function') syncMobileParamsAutoOpen(data);
    $('notes').value = data.notes || '';
    if (typeof syncNotesFoldUI === 'function') syncNotesFoldUI(data.notes || '', false);
    if (reset) {
      if ($('save-state')) $('save-state').textContent = '';
      if ($('save')) { $('save').hidden = true; $('save').textContent = '保存'; }
    }
  } else if (data.grind_eval && $('grind-eval') && !$('grind-eval').value.trim()) {
    // Allow background bed-photo grind backfill even if another param is mid-autosave
    $('grind-eval').value = data.grind_eval;
    if (typeof syncGrindRailUI === 'function') syncGrindRailUI(data.grind_eval);
    if (typeof syncBeanParamHints === 'function') syncBeanParamHints();
    if (typeof updateParamsFoldSummary === 'function') updateParamsFoldSummary(data);
  }
  renderReview(data);
  if (typeof renderBrewSensorySummary === 'function') renderBrewSensorySummary(data.sensory_summary);
  renderComments(data.comments, Boolean(reset));
  if (typeof syncGrindBedState === 'function') syncGrindBedState(data);
  const max = Math.max(.1, data.duration_ms / 1000);
  $('timeline').max = max;
  if (reset || data.status === 'running') $('timeline').value = max;
  drawChart(false);
  scheduleShareWarm(data);
}

$('play').addEventListener('click', () => {
  if (!current) return;
  if (playing) { pause(); return; }
  if (Number($('timeline').value) >= Number($('timeline').max)) $('timeline').value = 0;
  playing = true; lastFrame = performance.now();
  setPlayIcon(true); $('play').setAttribute('aria-label', '暂停回放');
  animation = requestAnimationFrame(tick);
});

$('timeline').addEventListener('input', () => { pause(); drawChart(true); });

for (const [id, value] of [['weight-chart', 'w'], ['flow-chart', 'f']]) {
  $(id).addEventListener('click', () => {
    metric = value;
    $('weight-chart').setAttribute('aria-pressed', String(value === 'w'));
    $('flow-chart').setAttribute('aria-pressed', String(value === 'f'));
    drawChart(false);
  });
}
if ($('compare-chart')) $('compare-chart').addEventListener('click', () => { showGhostCurve = !showGhostCurve; drawChart(false); });

function clearCommentPhoto() {
  pendingCommentPhoto = null;
  $('comment-file').value = ''; $('comment-preview').hidden = true;
  $('comment-photo-btn').classList.remove('has-photo');
}

$('comment-photo-btn').addEventListener('click', () => { $('comment-file').value = ''; $('comment-file').click(); });
$('comment-preview-clear').addEventListener('click', clearCommentPhoto);
$('comment-file').addEventListener('change', async () => {
  const file = $('comment-file').files[0];
  if (!file) return;
  $('comment-photo-btn').disabled = true; $('comment-preview').hidden = false; $('comment-preview-img').hidden = true;
  if ($('comment-preview-text')) $('comment-preview-text').textContent = '正在处理照片...';
  try {
    pendingCommentPhoto = await compressImage(file);
    $('comment-preview-img').src = pendingCommentPhoto; $('comment-preview-img').hidden = false;
    if ($('comment-preview-text')) $('comment-preview-text').textContent = '已附照片 · 点发送让 Leon 看图';
    $('comment-photo-btn').classList.add('has-photo');
  } catch (err) { clearCommentPhoto(); toast(err.message); }
  finally { $('comment-photo-btn').disabled = false; }
});

$('comment-form').addEventListener('submit', async e => {
  e.preventDefault();
  if (!current || current._partial) return;
  const content = $('comment-content').value.trim(), photo = pendingCommentPhoto;
  const sensory = typeof getDraftSensory === 'function' ? getDraftSensory() : null;
  if (!content && !photo && !sensory) { toast('点选风味色、五维评分、写口感或传照片均可提交'); return; }
  await postOptimisticComment({
    parentId: null, content, photo, sensory, btn: $('comment-submit'),
    onClear: () => { $('comment-content').value = ''; clearCommentPhoto(); if (typeof resetSensoryComposer === 'function') resetSensoryComposer(); },
    onRestore: () => {
      if (!$('comment-content').value) $('comment-content').value = content;
      if (sensory && typeof restoreDraftSensory === 'function') restoreDraftSensory(sensory);
      if (photo && !pendingCommentPhoto) {
        pendingCommentPhoto = photo; $('comment-preview-img').src = photo;
        $('comment-preview-img').hidden = false; $('comment-preview').hidden = false;
        $('comment-photo-btn').classList.add('has-photo');
      }
    },
    okToast: guestInfo.custom ? '已记录风味品鉴' : '已记录品鉴 · 点右上角可改昵称',
    pendingToast: photo
      ? '照片已上传，Leon 正在看粉层并画方向图...'
      : (guestInfo.custom ? '已记录品鉴，Leon 正在回复...' : '已记录品鉴 · 点右上角可改昵称'),
  });
});

async function saveCurrentBrewParams(isAuto = false) {
  if (!current || current._partial) return;
  clearTimeout(_quickSaveTimer);
  clearTimeout(_paramRetryTimer);
  const button = $('save'), id = current.id;
  const beanIdVal = $('bean-select').value ? Number($('bean-select').value) : null;
  const picked = beanIdVal ? beanList.find(b => b.id === beanIdVal) : null;
  const beanName = picked ? picked.name : (current.bean_id ? '' : (current.bean || ''));
  const nextDose = $('dose').value === '' ? null : Number($('dose').value);
  const nextTemp = $('temp').value === '' ? null : Number($('temp').value);
  if (nextDose !== null && (!Number.isFinite(nextDose) || nextDose <= 0 || nextDose > 200)) {
    if ($('save-state')) $('save-state').textContent = '粉量需在 1–200g';
    if (!isAuto) toast('粉量需在 1g 到 200g 之间');
    return;
  }
  if (nextTemp !== null && (!Number.isFinite(nextTemp) || nextTemp < 50 || nextTemp > 100)) {
    if ($('save-state')) $('save-state').textContent = '水温需在 50–100°C';
    if (!isAuto) toast('水温需在 50°C 到 100°C 之间');
    return;
  }
  const nextGrind = ($('grind-eval')?.value || '').trim();
  const nextNotes = $('notes').value;
  const prev = {
    bean_id: current.bean_id, bean: current.bean, notes: current.notes,
    dose_g: current.dose_g, temp_c: current.temp_c, grind_eval: current.grind_eval,
    grind_source: current.grind_source, bean_card: current.bean_card,
  };
  const stockChanged = prev.bean_id !== beanIdVal || prev.dose_g !== nextDose;
  const patch = {bean_id: beanIdVal, bean: beanName, notes: nextNotes, dose_g: nextDose, temp_c: nextTemp};
  if (nextGrind !== (prev.grind_eval || '')) patch.grind_eval = nextGrind;
  Object.assign(current, {
    bean_id: beanIdVal, bean: beanName, notes: nextNotes, dose_g: nextDose,
    temp_c: nextTemp, grind_eval: nextGrind, bean_card: picked || null,
  });
  dirty = false;
  if ($('save-state')) $('save-state').textContent = _paramRetryAttempt > 0 ? '同步中...' : '保存中...';
  updateDetailHeader(current);
  brews = brews.map(b => b.id === id ? {...b, bean: beanName, bean_id: beanIdVal, dose_g: nextDose, temp_c: nextTemp, grind_eval: nextGrind, notes: nextNotes} : b);
  if (typeof syncBeanParamHints === 'function') syncBeanParamHints(beanIdVal);
  renderList();
  if (button) button.disabled = true;
  beginMutation();
  let syncAfter = false;
  try {
    const data = normalizeDetail(await api(`/api/brews/${id}?compact=1&no_bean_card=1`, patch));
    _paramRetryAttempt = 0;
    if (data._versions) applyReturnedVersions(data._versions);
    cacheDetail(data, true);
    if (current && current.id === id) {
      current = data; dirty = false; updateDetailHeader(data);
      if (typeof syncGrindBedState === 'function') syncGrindBedState(data);
      else if ($('grind-source-badge')) $('grind-source-badge').hidden = data.grind_source !== 'bed_photo';
      if (button) { button.hidden = true; button.textContent = '保存'; }
      if ($('save-state')) {
        $('save-state').textContent = '已自动保存';
        clearTimeout($('save-state')._fadeTimer);
        $('save-state')._fadeTimer = setTimeout(() => {
          if ($('save-state')?.textContent === '已自动保存') $('save-state').textContent = '';
        }, 2200);
      }
    }
    brews = brews.map(b => b.id === id ? {...b, bean: data.bean, bean_id: data.bean_id, dose_g: data.dose_g, temp_c: data.temp_c, grind_eval: data.grind_eval, notes: data.notes, ver: data.ver || b.ver} : b);
    if (typeof syncBeanParamHints === 'function') syncBeanParamHints();
    renderList(); persistCurrentSnapshot();
    if (!isAuto) toast('参数已保存');
    if (stockChanged) { lastVersions.beans = ''; syncAfter = true; }
  } catch (error) {
    const isClientErr = Boolean(error && error.status >= 400 && error.status < 500);
    if (isClientErr) {
      _paramRetryAttempt = 0;
      if (current && current.id === id) {
        Object.assign(current, prev); dirty = false; updateDetailHeader(current);
        if ($('bean-select')) $('bean-select').value = prev.bean_id ? String(prev.bean_id) : '';
        if ($('dose')) $('dose').value = prev.dose_g != null ? String(prev.dose_g) : '';
        if ($('temp')) $('temp').value = prev.temp_c != null ? String(prev.temp_c) : '';
        if ($('grind-eval')) $('grind-eval').value = prev.grind_eval || '';
        if ($('notes')) $('notes').value = prev.notes || '';
        if (typeof syncGrindBedState === 'function') syncGrindBedState(current);
        if ($('save-state')) $('save-state').textContent = '';
      }
      brews = brews.map(b => b.id === id ? {...b, bean: prev.bean, bean_id: prev.bean_id, dose_g: prev.dose_g, temp_c: prev.temp_c, grind_eval: prev.grind_eval, notes: prev.notes} : b);
      if (typeof syncBeanParamHints === 'function') syncBeanParamHints();
      renderList();
      if (error.message) toast(error.message);
    } else if (current && current.id === id) {
      // Transient network/server hiccup: keep edits intact and auto-retry silently in background
      dirty = true;
      if ($('save-state')) $('save-state').textContent = '同步中...';
      _scheduleAutoSaveRetry(id);
    }
  } finally {
    if (button) button.disabled = false;
    endMutation();
    if (syncAfter) syncState({wait: 0});
  }
}

$('notes-form').addEventListener('input', e => {
  const tid = e.target?.id || '';
  // File input for bed photo uploads directly via its own handler; never dirty the params form!
  if (tid === 'grind-bed-file' || e.target?.type === 'file') return;
  if (tid === 'dose') { onQuickParamChanged('dose'); return; }
  if (tid === 'grind-eval') { onQuickParamChanged('grind'); return; }
  if (tid === 'notes') { onQuickParamChanged('notes'); return; }
  onQuickParamChanged('param');
});
$('notes-form').addEventListener('submit', e => { e.preventDefault(); saveCurrentBrewParams(true); });

$('brew-delete-btn')?.addEventListener('click', async () => {
  if (!current || current._partial || !current.source || current.source === 'scale') return;
  if (!confirm('确定删除这条手录冲煮记录吗？删除后无法恢复。')) return;
  const id = current.id;
  const btn = $('brew-delete-btn');
  btn.disabled = true;
  beginMutation();
  try {
    const res = await api(`/api/brews/${id}/delete`, {});
    if (res._versions) applyReturnedVersions(res._versions);
    detailCache.delete(id);
    deletePersistedDetail(id);
    brews = brews.filter(b => b.id !== id);
    const realCount = brews.filter(b => !b.practice).length;
    if ($('total-count')) $('total-count').textContent = String(realCount);
    if (lastStatus && lastStatus.stats) lastStatus.stats.total = realCount;
    current = null;
    dirty = false;
    lastVersions.beans = '';
    renderList();
    const nextVis = visibleBrews();
    if (nextVis.length) await selectBrew(nextVis[0].id);
    else $('detail').hidden = true;
    persistCurrentSnapshot();
    toast('已删除记录');
  } catch (err) {
    toast(err.message || '删除失败');
  } finally {
    btn.disabled = false;
    endMutation();
    syncState({wait: 0});
  }
});

$('like').addEventListener('click', async () => {
  if (!current || current._partial) return;
  const id = current.id, prevLiked = Boolean(current.liked), nextLiked = !prevLiked, seq = ++likeSeq;
  current.liked = nextLiked; $('like').setAttribute('aria-pressed', String(nextLiked));
  brews = brews.map(b => b.id === id ? {...b, liked: nextLiked} : b);
  renderList(); cacheDetail(current, true); persistCurrentSnapshot();
  toast(nextLiked ? '已标好喝' : '已取消标记');
  beginMutation();
  try {
    const data = normalizeDetail(await api(`/api/brews/${id}?compact=1&no_bean_card=1`, {liked: nextLiked}));
    if (data._versions) applyReturnedVersions(data._versions);
    if (seq !== likeSeq) return;
    cacheDetail(data, true);
    if (current && current.id === id) {
      current.liked = data.liked; if (data.ver) current.ver = data.ver;
      $('like').setAttribute('aria-pressed', String(Boolean(data.liked)));
    }
    brews = brews.map(b => b.id === id ? {...b, liked: data.liked, ver: data.ver || b.ver} : b);
    renderList(); persistCurrentSnapshot();
  } catch (error) {
    if (seq !== likeSeq) return;
    if (current && current.id === id) {
      current.liked = prevLiked;
      $('like').setAttribute('aria-pressed', String(prevLiked));
      cacheDetail(current, true);
    } else {
      const cached = lruGetDetail(id);
      if (cached) { cached.liked = prevLiked; cacheDetail(cached, true); }
    }
    brews = brews.map(b => b.id === id ? {...b, liked: prevLiked} : b);
    renderList(); persistCurrentSnapshot(); toast(error.message);
  } finally {
    endMutation();
  }
});

window.addEventListener('beforeunload', e => {
  if (typeof _pageUnloading !== 'undefined') _pageUnloading = true;
  if (dirty) { e.preventDefault(); e.returnValue = ''; }
});
window.addEventListener('pagehide', () => {
  if (typeof _pageUnloading !== 'undefined') _pageUnloading = true;
  pause();
  abortActivePoll();
  clearTimeout(pollTimer);
});
window.addEventListener('online', () => {
  if (typeof _pageUnloading !== 'undefined') _pageUnloading = false;
  if (dirty && current && !current._partial) { _paramRetryAttempt = 0; saveCurrentBrewParams(true); }
  if (typeof wakeAndSync === 'function') wakeAndSync({forceAbort: true});
});
window.addEventListener('pageshow', e => {
  if (typeof _pageUnloading !== 'undefined') _pageUnloading = false;
  if (e.persisted || (Date.now() - lastPollAt) > 2500) {
    if (dirty && current && !current._partial) { _paramRetryAttempt = 0; saveCurrentBrewParams(true); }
    if (typeof wakeAndSync === 'function') wakeAndSync({forceAbort: true});
  }
});
window.addEventListener('focus', () => {
  if ((Date.now() - lastPollAt) > 2500 && typeof wakeAndSync === 'function') wakeAndSync({forceAbort: true});
});
document.addEventListener('visibilitychange', () => {
  if (document.hidden) { pause(); abortActivePoll(); clearTimeout(pollTimer); }
  else {
    if (typeof _pageUnloading !== 'undefined') _pageUnloading = false;
    if (dirty && current && !current._partial) { _paramRetryAttempt = 0; saveCurrentBrewParams(true); }
    if (typeof wakeAndSync === 'function') wakeAndSync({forceAbort: true});
    else if (isLiveMode() || (Date.now() - lastPollAt) > 3000) syncState({wait: 0});
    else schedulePoll();
  }
});
window.addEventListener('resize', () => {
  if (!current || _resizeRaf) return;
  _resizeRaf = requestAnimationFrame(() => {
    _resizeRaf = 0;
    if (!current) return;
    const w = Math.max(280, $('chart').clientWidth || 320);
    if (!_chartScene || Math.abs(w - _chartScene.width) >= 2) drawChart(false);
  });
}, {passive: true});

async function startApp() {
  const fragment = new URLSearchParams(location.hash.slice(1));
  const key = fragment.get('key');
  if (key) {
    history.replaceState(null, '', location.pathname);
    try { await login(key); return; }
    catch (error) { showLogin(); $('login-error').textContent = error.message; return; }
  }
  await bootstrapLoad();
}
if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', () => { startApp(); }, {once: true});
else queueMicrotask(() => { startApp(); });
