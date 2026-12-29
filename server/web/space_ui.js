'use strict';

let currentSpace = null;
let myOwnedSpace = null;

function isOwnerLocked() {
  return Boolean(currentSpace && !currentSpace.is_owner);
}

function isCurrentSpaceReadOnly() {
  return Boolean(currentSpace && !currentSpace.is_owner && !currentSpace.is_main);
}

function _spaceAbsoluteUrl(slug) {
  if (!slug) return location.href.split('?')[0].split('#')[0];
  const base = location.pathname.includes('/s/')
    ? location.pathname.replace(/\/s\/[^/]+\/?$/, '/')
    : (location.pathname.endsWith('/') ? location.pathname : location.pathname + '/');
  return `${location.origin}${base}s/${slug}/`;
}

function _mainBarUrl() {
  if (location.pathname.includes('/s/')) return '../../';
  return './';
}

function _copyTextToClipboard(text, okMsg) {
  if (navigator.clipboard && navigator.clipboard.writeText) {
    navigator.clipboard.writeText(text).then(() => toast(okMsg)).catch(() => _fallbackCopy(text, okMsg));
  } else {
    _fallbackCopy(text, okMsg);
  }
}

function _fallbackCopy(text, okMsg) {
  try {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.className = 'sr-only';
    document.body.append(ta);
    ta.select();
    document.execCommand('copy');
    ta.remove();
    toast(okMsg);
  } catch {
    toast('复制失败，请长按地址栏复制链接');
  }
}

function applySpaceStatus(status) {
  if (!status) return;
  const sp = status.space || null;
  const mine = status.my_space || null;
  currentSpace = sp;
  myOwnedSpace = mine;

  const isPersonal = Boolean(sp && !sp.is_main);
  const ownerLocked = Boolean(sp && !sp.is_owner);
  const readOnly = Boolean(sp && !sp.is_owner && !sp.is_main);
  const prevOwnerLocked = document.body.classList.contains('owner-locked');
  document.body.classList.toggle('space-main', Boolean(sp && sp.is_main));
  document.body.classList.toggle('space-personal', isPersonal);
  document.body.classList.toggle('space-readonly', readOnly);
  document.body.classList.toggle('owner-locked', ownerLocked);
  if (prevOwnerLocked !== ownerLocked && typeof renderComments === 'function' && typeof current !== 'undefined' && current) {
    renderComments(current.comments, true);
  }
  if ($('role-tab-barista')) {
    $('role-tab-barista').textContent = readOnly ? '冲煮复盘' : '调参复盘';
  }
  if (typeof applyBrewRole === 'function') {
    applyBrewRole((isPersonal && readOnly) ? 'taster' : brewRole, false);
  }

  const brandName = $('brand-name');
  const brandSub = $('brand-sub');
  if (brandName && sp) brandName.textContent = isPersonal ? sp.title : '分杯';
  if (brandSub && sp) brandSub.textContent = isPersonal ? `SHARED POUR · /s/${sp.slug}` : 'SHARED POUR';
  if (sp) document.title = isPersonal ? `${sp.title} · 分杯` : '分杯 · SHARED POUR';

  const conn = $('connection');
  const bleOn = typeof bleState !== 'undefined' && bleState.connected;
  if (conn && isPersonal && !bleOn) conn.hidden = true;
  if ($('empty-title')) {
    if (readOnly) $('empty-title').textContent = '还没有冲煮记录';
    else if (isPersonal) $('empty-title').textContent = sp.title || '还没有冲煮记录';
    else $('empty-title').textContent = '还没有冲煮记录';
  }

  const spaceBtn = $('space-btn');
  const spaceLbl = $('space-btn-label');
  if (spaceBtn && spaceLbl) {
    spaceBtn.hidden = false;
    spaceBtn.classList.toggle('owned', Boolean((!isPersonal && mine) || (isPersonal && sp.is_owner)));
    if (!isPersonal) {
      spaceLbl.textContent = mine ? '我的吧台' : '开吧台';
      spaceBtn.title = mine ? '我的吧台' : '开吧台';
    } else if (sp.is_owner) {
      spaceLbl.textContent = '吧台管理';
      spaceBtn.title = '吧台管理';
    } else {
      spaceLbl.textContent = mine ? '我的吧台' : '开吧台';
      spaceBtn.title = mine ? '我的吧台' : '开吧台';
    }
  }

  if (typeof trackUxEvent === 'function' && sp) {
    const roleKind = sp.is_main ? 'main' : (sp.is_owner ? 'personal_owner' : 'personal_guest');
    const brewCnt = Number(status.stats?.total || 0);
    const beanCnt = Number(status.stats?.beans || 0);
    const stateKind = brewCnt > 0 ? 'active' : (beanCnt > 0 ? 'has_beans' : 'empty');
    trackUxEvent('page_open', `${roleKind}:${stateKind}`);
  }
  if (typeof checkSharedBeanQueryParams === 'function') {
    queueMicrotask(() => checkSharedBeanQueryParams());
  }
  if (typeof refreshEmptyFeaturedBeans === 'function') {
    queueMicrotask(() => refreshEmptyFeaturedBeans());
  }
}

const _SLUG_VALID_RE = /^[a-z0-9][a-z0-9-]{1,22}[a-z0-9]$/;
const _RESERVED_SLUGS = new Set([
  'api', 'main', 'admin', 'login', 'logout', 'static', 'assets',
  'healthz', 'coffee', 'space', 'spaces', 'v1', 's', 'sw', 'demo',
]);
let _slugManualTouched = false;
let _claimFallbackSlug = '';
let _pinyinScriptPromise = null;

function _ensurePinyinSlugLoaded() {
  if (typeof window.chineseToPinyinSlug === 'function') return Promise.resolve();
  if (_pinyinScriptPromise) return _pinyinScriptPromise;
  _pinyinScriptPromise = new Promise(resolve => {
    const src = document.body?.dataset?.pinyinSrc || 'pinyin_slug.js';
    const sc = document.createElement('script');
    sc.src = src;
    sc.async = true;
    sc.onload = () => {
      if (typeof _updateSlugPreview === 'function') _updateSlugPreview();
      resolve();
    };
    sc.onerror = () => {
      // Clear cached promise so subsequent claim opens or title edits can retry after flaky mobile networks
      _pinyinScriptPromise = null;
      sc.remove();
      resolve();
    };
    document.head.append(sc);
  });
  return _pinyinScriptPromise;
}

function _getClaimFallbackSlug() {
  if (!_claimFallbackSlug) {
    const rand = Math.random().toString(36).replace(/[^a-z0-9]/g, '').slice(0, 4) || 'pour';
    _claimFallbackSlug = `bar-${rand.padEnd(4, '0')}`;
  }
  return _claimFallbackSlug;
}

function _normalizeSlugInput(raw) {
  return String(raw || '')
    .trim()
    .toLowerCase()
    .replace(/[\s_]+/g, '-')
    .replace(/[^a-z0-9-]/g, '')
    .replace(/-{2,}/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 24);
}

function _suggestSlugFromTitle(title) {
  const raw = String(title || '').trim();
  if (!raw) return '';
  let slug = '';
  if (typeof window.chineseToPinyinSlug === 'function') {
    slug = _normalizeSlugInput(window.chineseToPinyinSlug(raw, 24));
  }
  if (!slug) slug = _normalizeSlugInput(raw);
  if (!slug) return _getClaimFallbackSlug();
  if (_RESERVED_SLUGS.has(slug) || slug.length < 3) {
    slug = `${slug.slice(0, 20)}-bar`.replace(/-{2,}/g, '-');
  }
  return slug.slice(0, 24).replace(/-+$/, '');
}

function _updateSlugPreview() {
  const titleInp = $('sp-title');
  const titlePrev = $('sp-title-preview');
  const titleVal = (titleInp?.value || '').trim();
  if (titlePrev) titlePrev.textContent = titleVal || '我的手冲角';

  const inp = $('sp-slug');
  const prev = $('sp-slug-preview');
  const pref = $('sp-slug-prefix');
  const errEl = $('sp-claim-error');
  const fullBase = _spaceAbsoluteUrl('__S__').replace('__S__/', '');
  const shortBase = fullBase.replace(/^https?:\/\//, '');
  if (pref) pref.textContent = shortBase;
  if (!inp || !prev) return;
  if (!_slugManualTouched) {
    inp.value = titleVal ? _suggestSlugFromTitle(titleVal) : '';
  }
  const clean = _normalizeSlugInput(inp.value);
  prev.textContent = shortBase + (clean || 'aming-bar');
  if (errEl) {
    const rawTrim = inp.value.trim().toLowerCase();
    if (!rawTrim) {
      if (errEl.textContent.includes('网址') || errEl.textContent.includes('保留')) errEl.textContent = '';
    } else if (/[^a-z0-9-\s_]/.test(rawTrim)) {
      errEl.textContent = '专属网址只支持小写字母、数字和连字符（例如 vivibar）';
    } else if (rawTrim.includes('--')) {
      errEl.textContent = '专属网址不能包含连续连字符 --';
    } else if (_RESERVED_SLUGS.has(clean)) {
      errEl.textContent = `「${clean}」是系统保留网址，请换一个（如 ${clean}-bar）`;
    } else if (clean && !_SLUG_VALID_RE.test(clean)) {
      errEl.textContent = '专属网址需 3–24 位小写字母或数字（首尾不能是 -）';
    } else if (errEl.textContent.includes('网址') || errEl.textContent.includes('保留')) {
      errEl.textContent = '';
    }
  }
}

function openSpaceClaimSheet() {
  const bd = $('space-claim-backdrop');
  if (!bd) return;
  _ensurePinyinSlugLoaded();
  if (typeof trackUxEvent === 'function') {
    trackUxEvent('bar_claim_open', (currentSpace && !currentSpace.is_main) ? 'personal' : 'main');
  }
  const curSlug = ($('sp-slug')?.value || '').trim();
  if (!curSlug) {
    _slugManualTouched = false;
    _claimFallbackSlug = '';
  }
  if ($('sp-claim-unlock-btn')) $('sp-claim-unlock-btn').hidden = !isCurrentSpaceReadOnly();
  if ($('sp-more-fields')) $('sp-more-fields').open = false;
  if ($('sp-claim-error')) $('sp-claim-error').textContent = '';
  _updateSlugPreview();
  bd.hidden = false;
  bd.setAttribute('aria-hidden', 'false');
  setTimeout(() => $('sp-title')?.focus(), 40);
}

function closeSpaceClaimSheet() {
  const bd = $('space-claim-backdrop');
  if (!bd) return;
  bd.hidden = true;
  bd.setAttribute('aria-hidden', 'true');
}

function openSpaceManageSheet() {
  const bd = $('space-manage-backdrop');
  if (!bd || !currentSpace) return;
  const isOwner = Boolean(currentSpace.is_owner);
  if ($('sp-manage-title')) $('sp-manage-title').textContent = isOwner ? `管理「${currentSpace.title}」` : `解锁「${currentSpace.title}」吧主权限`;
  if ($('sp-owner-panel')) $('sp-owner-panel').hidden = !isOwner;
  if ($('sp-unlock-panel')) $('sp-unlock-panel').hidden = isOwner;
  if ($('sp-manage-error')) $('sp-manage-error').textContent = '';
  if ($('sp-unlock-error')) $('sp-unlock-error').textContent = '';
  if ($('sp-manage-home-link')) $('sp-manage-home-link').href = _mainBarUrl();
  if ($('sp-unlock-claim-btn')) $('sp-unlock-claim-btn').hidden = Boolean(myOwnedSpace);

  if (isOwner) {
    const shareUrl = _spaceAbsoluteUrl(currentSpace.slug);
    if ($('sp-share-url')) $('sp-share-url').value = shareUrl;
    if ($('sp-edit-title')) $('sp-edit-title').value = currentSpace.title || '';
    if ($('sp-edit-subtitle')) $('sp-edit-subtitle').value = currentSpace.subtitle || '';
    const q = currentSpace.ai_quota;
    if (q && !q.unlimited && $('sp-quota-text') && $('sp-quota-bar')) {
      $('sp-quota-text').textContent = `剩余 ${q.remaining} / ${q.limit} 次`;
      $('sp-quota-bar').max = Math.max(1, q.limit);
      $('sp-quota-bar').value = Math.min(q.limit, q.used);
    }
  } else if ($('sp-unlock-pass')) {
    $('sp-unlock-pass').value = '';
  }

  bd.hidden = false;
  bd.setAttribute('aria-hidden', 'false');
  if (!isOwner) setTimeout(() => $('sp-unlock-pass')?.focus(), 40);
}

function closeSpaceManageSheet() {
  const bd = $('space-manage-backdrop');
  if (!bd) return;
  bd.hidden = true;
  bd.setAttribute('aria-hidden', 'true');
}

function _handleSpaceButtonClick() {
  const isPersonal = Boolean(currentSpace && !currentSpace.is_main);
  if (!isPersonal || !currentSpace.is_owner) {
    if (myOwnedSpace && myOwnedSpace.slug) {
      location.href = isPersonal ? `../${myOwnedSpace.slug}/` : `./s/${myOwnedSpace.slug}/`;
    } else {
      openSpaceClaimSheet();
    }
    return;
  }
  openSpaceManageSheet();
}

async function _submitClaimSpace(e) {
  e.preventDefault();
  const title = ($('sp-title')?.value || '').trim();
  const slugInp = $('sp-slug');
  const rawSlug = (slugInp?.value || '').trim();
  const slug = _normalizeSlugInput(rawSlug || _suggestSlugFromTitle(title));
  const passcode = ($('sp-passcode')?.value || '').trim();
  const subtitle = ($('sp-subtitle')?.value || '').trim();
  const errEl = $('sp-claim-error');
  const btn = $('sp-claim-submit');
  if (errEl) errEl.textContent = '';
  if (title.length < 2) {
    if (typeof trackUxEvent === 'function') trackUxEvent('bar_claim_err', 'short_title_client');
    if (errEl) errEl.textContent = '吧台名称至少 2 个字';
    $('sp-title')?.focus();
    return;
  }
  if (slugInp && slug && slug !== rawSlug) slugInp.value = slug;
  if (!slug || rawSlug.includes('--') || !_SLUG_VALID_RE.test(slug)) {
    if (typeof trackUxEvent === 'function') trackUxEvent('bar_claim_err', 'invalid_slug_client');
    if (errEl) errEl.textContent = '专属网址需填 3–24 位小写字母、数字或连字符（例如 vivibar）';
    slugInp?.focus();
    return;
  }
  if (_RESERVED_SLUGS.has(slug)) {
    if (typeof trackUxEvent === 'function') trackUxEvent('bar_claim_err', 'reserved_slug_client');
    if (errEl) errEl.textContent = `「${slug}」是系统保留网址，请换一个（如 ${slug}-bar）`;
    slugInp?.focus();
    return;
  }
  if (passcode.length < 4 || passcode.length > 40) {
    if (typeof trackUxEvent === 'function') trackUxEvent('bar_claim_err', 'invalid_passcode_client');
    if (errEl) errEl.textContent = '管理口令需填 4–40 个字符（不能全为空格）';
    $('sp-passcode')?.focus();
    return;
  }
  if (btn) btn.disabled = true;
  try {
    const res = await api('/api/spaces', {title, slug, passcode, subtitle});
    if (res.space && res.owner_token && typeof saveSpaceOwnerToken === 'function') {
      saveSpaceOwnerToken(res.space.id, res.owner_token);
    }
    if (typeof trackUxEvent === 'function') trackUxEvent('bar_claim_ok', `len:${slug.length}`);
    toast('专属吧台已建好，正在进入...');
    closeSpaceClaimSheet();
    const baseUrl = res.url || `./s/${res.space.slug}/`;
    const pendImp = window.__pendingImportBeanCode;
    window.__pendingImportBeanCode = '';
    location.href = pendImp ? `${baseUrl}?import_bean=${encodeURIComponent(pendImp)}` : baseUrl;
  } catch (err) {
    if (typeof trackUxEvent === 'function') trackUxEvent('bar_claim_err', String(err?.message || 'server_err').slice(0, 60));
    if (errEl) errEl.textContent = err.message || '认领失败，请检查填写信息';
  } finally {
    if (btn) btn.disabled = false;
  }
}

async function _submitUnlockSpace(e) {
  e.preventDefault();
  const passcode = ($('sp-unlock-pass')?.value || '').trim();
  const errEl = $('sp-unlock-error');
  const btn = $('sp-unlock-submit');
  if (errEl) errEl.textContent = '';
  if (btn) btn.disabled = true;
  try {
    const res = await api('/api/space/unlock', {passcode});
    if (res.space && res.owner_token && typeof saveSpaceOwnerToken === 'function') {
      saveSpaceOwnerToken(res.space.id, res.owner_token);
    }
    if (res.space && lastStatus) {
      lastStatus.space = res.space;
      applySpaceStatus(lastStatus);
    }
    closeSpaceManageSheet();
    toast('已解锁吧主权限，本机已自动记住');
    await forceRefresh();
  } catch (err) {
    if (errEl) errEl.textContent = err.message || '口令验证失败';
  } finally {
    if (btn) btn.disabled = false;
  }
}

async function _submitSpaceSettings(e) {
  e.preventDefault();
  const title = ($('sp-edit-title')?.value || '').trim();
  const subtitle = ($('sp-edit-subtitle')?.value || '').trim();
  const errEl = $('sp-manage-error');
  const btn = $('sp-edit-submit');
  if (errEl) errEl.textContent = '';
  if (btn) btn.disabled = true;
  try {
    const res = await api('/api/space/settings', {title, subtitle});
    if (res.space && lastStatus) {
      lastStatus.space = res.space;
      applySpaceStatus(lastStatus);
      persistCurrentSnapshot();
    }
    closeSpaceManageSheet();
    toast('吧台信息已保存');
  } catch (err) {
    if (errEl) errEl.textContent = err.message || '保存失败';
  } finally {
    if (btn) btn.disabled = false;
  }
}

function openMainLockSheet() {
  const bd = $('main-lock-backdrop');
  if (!bd || !currentSpace) return;
  if (!currentSpace.is_main) {
    openSpaceManageSheet();
    return;
  }
  if (!currentSpace.has_lock) return;
  const unlocked = Boolean(currentSpace.is_owner);
  if ($('main-lock-title')) $('main-lock-title').textContent = unlocked ? '管理已开启' : '输入口令';
  if ($('main-lock-form')) $('main-lock-form').hidden = unlocked;
  if ($('main-lock-active')) $('main-lock-active').hidden = !unlocked;
  if ($('main-lock-error')) $('main-lock-error').textContent = '';
  if ($('main-lock-pass')) $('main-lock-pass').value = '';
  bd.hidden = false;
  bd.setAttribute('aria-hidden', 'false');
  if (!unlocked) setTimeout(() => $('main-lock-pass')?.focus(), 40);
}

function closeMainLockSheet() {
  const bd = $('main-lock-backdrop');
  if (!bd) return;
  bd.hidden = true;
  bd.setAttribute('aria-hidden', 'true');
}

async function _submitMainLock(e) {
  e.preventDefault();
  const passcode = ($('main-lock-pass')?.value || '').trim();
  const errEl = $('main-lock-error');
  const btn = $('main-lock-submit');
  if (!passcode) return;
  if (errEl) errEl.textContent = '';
  if (btn) btn.disabled = true;
  try {
    const res = await api('/api/space/unlock', {passcode});
    if (res.space && res.owner_token && typeof saveSpaceOwnerToken === 'function') {
      saveSpaceOwnerToken(res.space.id, res.owner_token);
    }
    if (res.space && lastStatus) {
      lastStatus.space = res.space;
      applySpaceStatus(lastStatus);
    }
    closeMainLockSheet();
    toast('已开启管理，本机已自动记住');
    if (typeof drawChart === 'function') drawChart(false);
    if (typeof renderComments === 'function' && typeof current !== 'undefined' && current) renderComments(current.comments, true);
    if (typeof renderBeans === 'function') renderBeans(true);
    if (typeof renderLatteWall === 'function') renderLatteWall(true);
    await forceRefresh();
  } catch (err) {
    if (errEl) errEl.textContent = err.message || '口令不正确';
    $('main-lock-pass')?.select?.();
  } finally {
    if (btn) btn.disabled = false;
  }
}

async function _exitMainLock() {
  const btn = $('main-lock-exit');
  if (btn) btn.disabled = true;
  try {
    const res = await api('/api/space/lock', {});
    if (res.space && typeof clearSpaceOwnerToken === 'function') {
      clearSpaceOwnerToken(res.space.id);
    }
    if (res.space && lastStatus) {
      lastStatus.space = res.space;
      applySpaceStatus(lastStatus);
    }
    closeMainLockSheet();
    toast('已退出管理');
    if (typeof drawChart === 'function') drawChart(false);
    if (typeof renderComments === 'function' && typeof current !== 'undefined' && current) renderComments(current.comments, true);
    if (typeof renderBeans === 'function') renderBeans(true);
    if (typeof renderLatteWall === 'function') renderLatteWall(true);
    await forceRefresh();
  } catch (err) {
    toast(err.message || '操作失败');
  } finally {
    if (btn) btn.disabled = false;
  }
}

function _wireBrandTripleTap() {
  const brand = document.querySelector('header.top .brand');
  if (!brand || brand.dataset.lockWired === '1') return;
  brand.dataset.lockWired = '1';
  let taps = [];
  let singleTimer = 0;
  brand.addEventListener('click', e => {
    e.preventDefault();
    const now = Date.now();
    taps = taps.filter(t => now - t <= 750);
    taps.push(now);
    clearTimeout(singleTimer);
    if (taps.length >= 3) {
      taps = [];
      openMainLockSheet();
      return;
    }
    if (taps.length === 1) {
      singleTimer = setTimeout(() => {
        if (taps.length === 1) {
          taps = [];
          if (typeof setView === 'function') setView('all');
          window.scrollTo({top: 0, behavior: 'smooth'});
        }
      }, 300);
    }
  });
}

function initSpaceUI() {
  _wireBrandTripleTap();
  $('main-lock-close')?.addEventListener('click', closeMainLockSheet);
  $('main-lock-backdrop')?.addEventListener('click', e => {
    if (e.target === $('main-lock-backdrop')) closeMainLockSheet();
  });
  $('main-lock-form')?.addEventListener('submit', _submitMainLock);
  $('main-lock-exit')?.addEventListener('click', _exitMainLock);
  $('space-btn')?.addEventListener('click', _handleSpaceButtonClick);
  $('sp-share-copy-btn')?.addEventListener('click', () => {
    if (!currentSpace) return;
    _copyTextToClipboard(_spaceAbsoluteUrl(currentSpace.slug), '已复制专属吧台链接');
  });
  $('sp-title')?.addEventListener('input', () => {
    if (typeof window.chineseToPinyinSlug !== 'function') _ensurePinyinSlugLoaded();
    _updateSlugPreview();
  });
  $('sp-slug')?.addEventListener('input', () => {
    _slugManualTouched = Boolean($('sp-slug')?.value.trim());
    _updateSlugPreview();
  });
  $('sp-slug')?.addEventListener('blur', () => {
    const inp = $('sp-slug');
    if (!inp || !inp.value.trim()) return;
    const norm = _normalizeSlugInput(inp.value);
    if (norm) inp.value = norm;
    _updateSlugPreview();
  });
  $('space-claim-close')?.addEventListener('click', closeSpaceClaimSheet);
  $('space-claim-backdrop')?.addEventListener('click', e => {
    if (e.target === $('space-claim-backdrop')) closeSpaceClaimSheet();
  });
  let _lastNativeInvalidAt = 0;
  $('space-claim-form')?.addEventListener('invalid', e => {
    const now = Date.now();
    if (now - _lastNativeInvalidAt < 400) return;
    _lastNativeInvalidAt = now;
    if (typeof trackUxEvent === 'function') {
      trackUxEvent('bar_claim_err', `native_${e.target?.id || 'field'}`);
    }
  }, true);
  $('space-claim-form')?.addEventListener('submit', _submitClaimSpace);
  $('sp-claim-unlock-btn')?.addEventListener('click', () => {
    closeSpaceClaimSheet();
    openSpaceManageSheet();
  });

  $('space-manage-close')?.addEventListener('click', closeSpaceManageSheet);
  $('space-manage-backdrop')?.addEventListener('click', e => {
    if (e.target === $('space-manage-backdrop')) closeSpaceManageSheet();
  });
  $('sp-unlock-form')?.addEventListener('submit', _submitUnlockSpace);
  $('sp-edit-form')?.addEventListener('submit', _submitSpaceSettings);
  $('sp-unlock-claim-btn')?.addEventListener('click', () => {
    closeSpaceManageSheet();
    openSpaceClaimSheet();
  });
  document.addEventListener('keydown', e => {
    if (e.key !== 'Escape') return;
    if ($('timer-sheet-backdrop') && !$('timer-sheet-backdrop').hidden) closeBrewTimerSheet(false);
    else if ($('main-lock-backdrop') && !$('main-lock-backdrop').hidden) closeMainLockSheet();
    else if ($('space-claim-backdrop') && !$('space-claim-backdrop').hidden) closeSpaceClaimSheet();
    else if ($('space-manage-backdrop') && !$('space-manage-backdrop').hidden) closeSpaceManageSheet();
  });
}

if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', initSpaceUI, {once: true});
else queueMicrotask(initSpaceUI);
