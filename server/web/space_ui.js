'use strict';

let currentSpace = null;
let myOwnedSpace = null;

function isCurrentSpaceReadOnly() {
  return Boolean(currentSpace && !currentSpace.is_main && !currentSpace.is_owner);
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
  const readOnly = Boolean(isPersonal && !sp.is_owner);
  document.body.classList.toggle('space-personal', isPersonal);
  document.body.classList.toggle('space-readonly', readOnly);
  if (typeof applyBrewRole === 'function') applyBrewRole(readOnly ? 'taster' : brewRole, false);

  const brandName = $('brand-name');
  const brandSub = $('brand-sub');
  if (brandName && sp) brandName.textContent = isPersonal ? sp.title : '分杯';
  if (brandSub && sp) brandSub.textContent = isPersonal ? `SHARED POUR · /s/${sp.slug}` : 'SHARED POUR';
  if (sp) document.title = isPersonal ? `${sp.title} · 分杯` : '分杯 · SHARED POUR';

  const conn = $('connection');
  const bleOn = typeof bleState !== 'undefined' && bleState.connected;
  if (conn && isPersonal && !bleOn) conn.hidden = true;
  if ($('desk-live-idle')) {
    if (readOnly) $('desk-live-idle').textContent = '访客共饮模式 · 可看曲线、写品鉴与保存图卡';
    else $('desk-live-idle').textContent = isPersonal ? '无需蓝牙秤，点下方按钮直接计时或录杯' : '开秤自动记杯，也可无秤计时';
  }
  if ($('empty-title')) {
    if (readOnly) $('empty-title').textContent = '这间吧台刚开张，等吧主冲完第一杯';
    else if (isPersonal) $('empty-title').textContent = `欢迎来到「${sp.title}」，开始记第一杯吧`;
    else $('empty-title').textContent = '开秤冲第一杯，或无秤记一杯';
  }

  const spaceBtn = $('space-btn');
  const spaceLbl = $('space-btn-label');
  if (spaceBtn && spaceLbl) {
    spaceBtn.hidden = false;
    spaceBtn.classList.toggle('owned', Boolean((!isPersonal && mine) || (isPersonal && sp.is_owner)));
    if (!isPersonal) {
      spaceLbl.textContent = mine ? '我的吧台' : '开吧台';
      spaceBtn.title = mine ? `进入我的专属吧台：${mine.title}` : '免费认领一间属于你的个人咖啡吧台';
    } else if (sp.is_owner) {
      spaceLbl.textContent = '吧台管理';
      spaceBtn.title = '查看分享链接、每日 AI 额度与吧台设置';
    } else {
      spaceLbl.textContent = '解锁吧主';
      spaceBtn.title = '输入吧主口令以解锁编辑权限';
    }
  }

  const strip = $('space-strip');
  if (strip) {
    strip.hidden = !isPersonal;
    if (isPersonal) {
      if ($('space-strip-title')) {
        $('space-strip-title').textContent = sp.subtitle || `${sp.title} · 专属手冲吧台`;
      }
      const qEl = $('space-strip-quota');
      if (qEl) {
        const q = sp.ai_quota;
        if (sp.is_owner && q && !q.unlimited) {
          qEl.hidden = false;
          qEl.textContent = `今日 AI ${q.remaining}/${q.limit}`;
          qEl.classList.toggle('low', q.remaining <= 2);
        } else if (!sp.is_owner) {
          qEl.hidden = false;
          qEl.textContent = '访客共饮模式';
          qEl.classList.remove('low');
        } else {
          qEl.hidden = true;
        }
      }
      if ($('space-strip-home')) $('space-strip-home').href = _mainBarUrl();
    }
  }
}

function _updateSlugPreview() {
  const titleInp = $('sp-title');
  const titlePrev = $('sp-title-preview');
  if (titlePrev) titlePrev.textContent = (titleInp?.value || '').trim() || '我的手冲角';

  const inp = $('sp-slug');
  const prev = $('sp-slug-preview');
  const pref = $('sp-slug-prefix');
  const fullBase = _spaceAbsoluteUrl('__S__').replace('__S__/', '');
  const shortBase = fullBase.replace(/^https?:\/\//, '');
  if (pref) pref.textContent = shortBase;
  if (!inp || !prev) return;
  const clean = inp.value.trim().toLowerCase().replace(/[^a-z0-9-]/g, '');
  prev.textContent = shortBase + (clean || 'aming-bar');
}

function openSpaceClaimSheet() {
  const bd = $('space-claim-backdrop');
  if (!bd) return;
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
  if (!isPersonal) {
    if (myOwnedSpace && myOwnedSpace.slug) {
      location.href = `./s/${myOwnedSpace.slug}/`;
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
  const slug = ($('sp-slug')?.value || '').trim().toLowerCase();
  const passcode = ($('sp-passcode')?.value || '').trim();
  const subtitle = ($('sp-subtitle')?.value || '').trim();
  const errEl = $('sp-claim-error');
  const btn = $('sp-claim-submit');
  if (errEl) errEl.textContent = '';
  if (btn) btn.disabled = true;
  try {
    const res = await api('/api/spaces', {title, slug, passcode, subtitle});
    toast('专属吧台已建好，正在进入...');
    closeSpaceClaimSheet();
    location.href = res.url || `./s/${res.space.slug}/`;
  } catch (err) {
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
    if (res.space && lastStatus) {
      lastStatus.space = res.space;
      applySpaceStatus(lastStatus);
    }
    closeSpaceManageSheet();
    toast('已解锁吧主权限');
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

function initSpaceUI() {
  $('space-btn')?.addEventListener('click', _handleSpaceButtonClick);
  $('space-strip-copy')?.addEventListener('click', () => {
    if (!currentSpace) return;
    _copyTextToClipboard(_spaceAbsoluteUrl(currentSpace.slug), '已复制吧台链接，发给朋友就能一起看曲线品鉴');
  });
  $('sp-share-copy-btn')?.addEventListener('click', () => {
    if (!currentSpace) return;
    _copyTextToClipboard(_spaceAbsoluteUrl(currentSpace.slug), '已复制专属吧台链接');
  });
  $('sp-title')?.addEventListener('input', _updateSlugPreview);
  $('sp-slug')?.addEventListener('input', _updateSlugPreview);
  $('space-claim-close')?.addEventListener('click', closeSpaceClaimSheet);
  $('space-claim-backdrop')?.addEventListener('click', e => {
    if (e.target === $('space-claim-backdrop')) closeSpaceClaimSheet();
  });
  $('space-claim-form')?.addEventListener('submit', _submitClaimSpace);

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
    else if ($('space-claim-backdrop') && !$('space-claim-backdrop').hidden) closeSpaceClaimSheet();
    else if ($('space-manage-backdrop') && !$('space-manage-backdrop').hidden) closeSpaceManageSheet();
  });
}

if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', initSpaceUI, {once: true});
else queueMicrotask(initSpaceUI);
