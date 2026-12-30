'use strict';
let uploadTargetBeanId = null;
let lightboxState = null;
let lastBeansSig = '';
let _webpEncodeSupported = null;
const beanRecipeDoseMap = new Map();
const _mobileOpenBeanRecipes = new Set();

function _parseRecipeMetrics(r) {
  const dose = Math.max(5, Math.min(80, Number(r?.dose_g) || 15));
  const water = Number(r?.water_g) >= 50 ? Number(r.water_g) : Math.round(dose * 16);
  const tm = String(r?.temp_c || '').match(/(\d+(?:\.\d+)?)/);
  const temp = tm ? Number(tm[1]) : 92;
  return {dose, water, temp};
}

function _scaleStepGrams(step, scale) {
  if (!step || Math.abs(scale - 1) < 0.02) return step;
  return String(step).replace(/(?<![\d.])(\d+(?:\.\d+)?)\s*(g|克)(?![/\s]*(?:s|秒))/gi, (m, num, unit) => {
    const v = Number(num);
    if (!Number.isFinite(v) || v < 8) return m;
    return `${Math.max(5, Math.round(v * scale))}${unit}`;
  });
}

async function quickSaveBeanWeight(b, nextWeightG) {
  if (!b || !b.id) return;
  const val = Math.max(1, Math.min(5000, Math.round(Number(nextWeightG) * 10) / 10));
  if (!Number.isFinite(val)) return;
  beginMutation();
  try {
    const saved = await api(`/api/beans/${b.id}`, {weight_g: val});
    if (saved && saved.id) upsertBeanLocal(saved);
    renderBeans(true);
    persistCurrentSnapshot();
    toast(`已更新库存：剩 ${saved?.remaining_g ?? Math.max(0, Math.round(val - (b.used_g || 0)))}g`);
  } catch (err) {
    toast(err.message);
  } finally {
    endMutation();
  }
}

function markBeansDirty() {
  lastBeansSig = '';
}

function fileToDataUrl(file) {
  return new Promise((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => resolve(String(r.result));
    r.onerror = () => reject(new Error('无法读取本地图片文件'));
    r.readAsDataURL(file);
  });
}

function _encodeBlob(canvas, mime, quality) {
  if (typeof canvas.convertToBlob === 'function') {
    return canvas.convertToBlob({type: mime, quality});
  }
  return new Promise(resolve => {
    if (typeof canvas.toBlob === 'function') canvas.toBlob(b => resolve(b), mime, quality);
    else resolve(null);
  });
}

async function drawToCompressedDataUrl(source, w, h) {
  const scale = Math.min(1, 1280 / Math.max(w, h));
  const cw = Math.max(1, Math.round(w * scale));
  const ch = Math.max(1, Math.round(h * scale));
  const useOff = typeof OffscreenCanvas !== 'undefined';
  const canvas = useOff ? new OffscreenCanvas(cw, ch) : document.createElement('canvas');
  canvas.width = cw;
  canvas.height = ch;
  const ctx = canvas.getContext('2d');
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, cw, ch);
  ctx.drawImage(source, 0, 0, cw, ch);

  let blob = null;
  if (_webpEncodeSupported !== false) {
    try {
      const wb = await _encodeBlob(canvas, 'image/webp', 0.80);
      if (wb && wb.type === 'image/webp') {
        _webpEncodeSupported = true;
        blob = wb;
        if (blob.size > 650_000) blob = await _encodeBlob(canvas, 'image/webp', 0.62);
        if (blob && blob.size > 850_000) blob = await _encodeBlob(canvas, 'image/webp', 0.45);
      } else {
        _webpEncodeSupported = false;
      }
    } catch {
      _webpEncodeSupported = false;
    }
  }
  if (!blob) {
    blob = await _encodeBlob(canvas, 'image/jpeg', 0.82);
    if (blob && blob.size > 650_000) blob = await _encodeBlob(canvas, 'image/jpeg', 0.65);
    if (blob && blob.size > 850_000) blob = await _encodeBlob(canvas, 'image/jpeg', 0.45);
  }
  if (blob) return fileToDataUrl(blob);
  if (!useOff && typeof canvas.toDataURL === 'function') {
    let out = canvas.toDataURL('image/jpeg', 0.82);
    if (out.length > 900_000) out = canvas.toDataURL('image/jpeg', 0.65);
    if (out.length > 1_200_000) out = canvas.toDataURL('image/jpeg', 0.45);
    return out;
  }
  throw new Error('图片压缩失败，请重试');
}

async function compressImage(file) {
  if (typeof createImageBitmap === 'function') {
    try {
      const bmp = await createImageBitmap(file);
      try { return await drawToCompressedDataUrl(bmp, bmp.width, bmp.height); }
      finally { bmp.close(); }
    } catch {}
  }
  const rawUrl = await fileToDataUrl(file);
  try {
    const img = await new Promise((resolve, reject) => {
      const i = new Image();
      i.onload = () => resolve(i);
      i.onerror = () => reject(new Error('图片解码失败'));
      i.src = rawUrl;
    });
    return await drawToCompressedDataUrl(img, img.naturalWidth || img.width, img.naturalHeight || img.height);
  } catch {
    if (file.size <= 950_000 && /^data:image\/(jpeg|jpg|png|webp);base64,/i.test(rawUrl)) {
      return rawUrl;
    }
    throw new Error('当前图片格式暂无法解析，请用手机直接拍照或选 JPG/PNG 图片');
  }
}

function upsertBeanLocal(bean) {
  if (!bean || !bean.id) return;
  if (bean._versions) applyReturnedVersions(bean._versions);
  const idx = beanList.findIndex(x => x.id === bean.id);
  if (idx >= 0) beanList[idx] = {...beanList[idx], ...bean};
  else beanList = [bean, ...beanList];
  if (bean.active) {
    for (const x of beanList) if (x.id !== bean.id) x.active = false;
    if (lastStatus) lastStatus.active_bean = bean;
    if (typeof renderActiveBeanPills === 'function') renderActiveBeanPills(bean);
  }
  if (lastStatus && lastStatus.stats) {
    lastStatus.stats.beans = beanList.length;
    if ($('bean-count')) $('bean-count').textContent = String(beanList.length);
  }
  markBeansDirty();
  if (!dirty && current) renderBeanSelect(current.bean_id, current.bean);
}

function openBeanCardScanner(source = 'toolbar') {
  if (typeof trackUxEvent === 'function') trackUxEvent('bean_scan_open', source);
  uploadTargetBeanId = null;
  const inp = $('bean-file');
  if (!inp) return;
  inp.value = '';
  inp.click();
}

$('bean-scan-btn').addEventListener('click', () => openBeanCardScanner('toolbar'));

$('bean-file').addEventListener('cancel', () => {
  if (typeof trackUxEvent === 'function') trackUxEvent('bean_scan_cancel', uploadTargetBeanId ? 'update_bean' : 'new_bean');
  uploadTargetBeanId = null;
});

$('bean-file').addEventListener('change', async () => {
  const file = $('bean-file').files[0];
  if (!file) return;
  const targetId = uploadTargetBeanId;
  const btn = $('bean-scan-btn');
  btn.disabled = true;
  toast('正在压缩并上传豆卡...');
  abortActivePoll();
  try {
    const dataUrl = await compressImage(file);
    let saved;
    if (targetId) {
      saved = await api(`/api/beans/${targetId}`, {image_data: dataUrl});
      toast('已更新豆卡，AI 正在重新识别...');
    } else {
      saved = await api('/api/beans', {image_data: dataUrl, active: true});
      if (typeof trackUxEvent === 'function') trackUxEvent('bean_scan_ok', 'new_bean');
      toast('豆卡已上传，AI 正在识卡并生成配方...');
    }
    if (saved && saved.id) upsertBeanLocal(saved);
    pollDelayMs = 1200;
    renderBeans(true);
    persistCurrentSnapshot();
    schedulePoll(350);
  } catch (error) {
    if (typeof trackUxEvent === 'function') trackUxEvent('bean_scan_err', String(error?.message || 'err').slice(0, 60));
    toast(error.message);
  }
  finally { uploadTargetBeanId = null; btn.disabled = false; }
});

function renderAdvisor(adv) {
  const card = $('advisor-card');
  if (!beanList.length || !adv || !adv.pick_today) { card.hidden = true; return; }
  card.hidden = false;
  $('advisor-pick').textContent = `今日优先：${adv.pick_today}`;
  $('advisor-reason').textContent = adv.reason || '';
  $('advisor-leftover').textContent = adv.leftover_plan || '';
  const st = $('advisor-status');
  if (st) st.textContent = adv.updated_ms ? `自动同步 · ${date(adv.updated_ms)}` : '自动同步';
}

let _lbWipePct = 50;
let _lbWipeBound = false;

function _applyLightboxWipe(pct) {
  _lbWipePct = Math.max(5, Math.min(95, Math.round(pct)));
  const topWrap = $('lightbox-wipe-top-wrap');
  const div = $('lightbox-wipe-divider');
  const knob = $('lightbox-wipe-knob');
  if (topWrap) topWrap.style.clipPath = `inset(0 ${100 - _lbWipePct}% 0 0)`;
  if (div) div.style.left = `${_lbWipePct}%`;
  if (knob) knob.setAttribute('aria-valuenow', String(_lbWipePct));
}

function _initLightboxWipeEvents() {
  if (_lbWipeBound) return;
  const stage = $('lightbox-wipe');
  const knob = $('lightbox-wipe-knob');
  const blend = $('lightbox-blend');
  if (!stage) return;
  _lbWipeBound = true;
  stage.addEventListener('click', e => e.stopPropagation());
  const updateFromX = cx => {
    const rect = stage.getBoundingClientRect();
    if (!rect.width) return;
    _applyLightboxWipe(((cx - rect.left) / rect.width) * 100);
  };
  let dragging = false;
  stage.addEventListener('pointerdown', ev => {
    if (ev.button !== 0 && ev.pointerType === 'mouse') return;
    dragging = true;
    stage.setPointerCapture?.(ev.pointerId);
    updateFromX(ev.clientX);
  });
  stage.addEventListener('pointermove', ev => {
    if (!dragging) return;
    updateFromX(ev.clientX);
  });
  const endDrag = ev => {
    if (!dragging) return;
    dragging = false;
    stage.releasePointerCapture?.(ev.pointerId);
  };
  stage.addEventListener('pointerup', endDrag);
  stage.addEventListener('pointercancel', endDrag);
  knob?.addEventListener('keydown', ev => {
    if (ev.key === 'ArrowLeft') { ev.preventDefault(); _applyLightboxWipe(_lbWipePct - 5); }
    else if (ev.key === 'ArrowRight') { ev.preventDefault(); _applyLightboxWipe(_lbWipePct + 5); }
  });
  blend?.addEventListener('input', () => {
    const base = $('lightbox-wipe-base');
    if (base) base.style.opacity = String(Math.max(0, Math.min(1, Number(blend.value || 100) / 100)));
  });
}

function openPairLightbox(pair, showAlt, compareMode = false) {
  _initLightboxWipeEvents();
  const both = Boolean(pair.url && pair.altUrl);
  const inCompare = Boolean(compareMode && both);
  lightboxState = {pair, showAlt: Boolean(showAlt && pair.altUrl), compareMode: inCompare};
  const showingAlt = lightboxState.showAlt;
  const activeUrl = showingAlt ? pair.altUrl : pair.url;
  const otherUrl = showingAlt ? pair.url : pair.altUrl;

  const singleImg = $('lightbox-img');
  const wipe = $('lightbox-wipe');
  if (inCompare && wipe) {
    singleImg.hidden = true;
    wipe.hidden = false;
    if ($('lightbox-wipe-base')) {
      $('lightbox-wipe-base').src = pair.url;
      $('lightbox-wipe-base').style.opacity = '1';
    }
    if ($('lightbox-wipe-top')) $('lightbox-wipe-top').src = pair.altUrl;
    if ($('lightbox-wipe-lbl-l')) $('lightbox-wipe-lbl-l').textContent = pair.leftLabel || pair.altCaption || '原图';
    if ($('lightbox-wipe-lbl-r')) $('lightbox-wipe-lbl-r').textContent = pair.rightLabel || '导图';
    if ($('lightbox-blend')) $('lightbox-blend').value = '100';
    _applyLightboxWipe(50);
    $('lightbox-caption').textContent = pair.caption || '左右拖动拉帘对照';
  } else {
    if (wipe) wipe.hidden = true;
    singleImg.hidden = false;
    singleImg.src = activeUrl;
    $('lightbox-caption').textContent = showingAlt ? pair.altCaption : pair.caption;
  }

  if ($('lightbox-blend-wrap')) $('lightbox-blend-wrap').hidden = !inCompare;
  if ($('lightbox-compare-btn')) {
    $('lightbox-compare-btn').hidden = !both;
    $('lightbox-compare-btn').textContent = inCompare ? '退出拉帘' : '拉帘对照';
  }
  $('lightbox-switch').hidden = !both || inCompare;
  if (both) {
    $('lightbox-switch').textContent = showingAlt ? pair.toMain : pair.toAlt;
    if (otherUrl) warmImageUrl(otherUrl);
  }
  const actBox = $('lightbox-actions');
  if (actBox) {
    actBox.replaceChildren();
    const acts = Array.isArray(pair.actions) ? pair.actions : [];
    actBox.hidden = !acts.length;
    for (const a of acts) {
      const b = element('button', 'lightbox-act-btn', a.label);
      b.type = 'button';
      b.addEventListener('click', () => { $('lightbox').hidden = true; a.onClick(); });
      actBox.append(b);
    }
  }
  $('lightbox-bar').hidden = false;
  $('lightbox').hidden = false;
}

function openLightbox(bean, mode) {
  const actions = [
    {
      label: bean.has_image ? '换图' : '拍卡',
      onClick: () => { uploadTargetBeanId = bean.id; $('bean-file').value = ''; $('bean-file').click(); },
    },
  ];
  if (bean.has_image && bean.has_art) {
    actions.push({
      label: bean.show_art ? '封面改原图' : '封面改插画',
      onClick: async () => {
        const nextArt = !Boolean(bean.show_art);
        const prevArt = Boolean(bean.show_art);
        bean.show_art = nextArt;
        markBeansDirty();
        renderBeans(true);
        persistCurrentSnapshot();
        beginMutation();
        try {
          const saved = await api(`/api/beans/${bean.id}`, {show_art: nextArt});
          if (saved && saved.id) upsertBeanLocal(saved);
          renderBeans(true);
          persistCurrentSnapshot();
          toast(nextArt ? '已设为显示插画封面' : '已设为显示豆卡原图');
        } catch (err) {
          bean.show_art = prevArt;
          markBeansDirty();
          renderBeans(true);
          persistCurrentSnapshot();
          toast(err.message);
        } finally {
          endMutation();
        }
      },
    });
  }
  if (bean.art_status !== 'pending') {
    actions.push({
      label: bean.has_art ? '重绘插画' : '绘插画',
      onClick: async () => {
        const prevStatus = bean.art_status;
        bean.art_status = 'pending';
        markBeansDirty();
        renderBeans(true);
        toast('开始研判风味并绘制手绘插画...');
        abortActivePoll();
        try {
          const updated = await api(`/api/beans/${bean.id}/illustrate`, {});
          if (updated && updated.id) upsertBeanLocal(updated);
          pollDelayMs = 1200;
          renderBeans(true);
          persistCurrentSnapshot();
          schedulePoll(350);
        } catch (err) {
          bean.art_status = prevStatus;
          markBeansDirty();
          renderBeans(true);
          toast(err.message);
        }
      },
    });
  }
  openPairLightbox({
    url: bean.art_url || bean.image_url,
    caption: bean.art_url ? (bean.art_summary || '手绘风味插画') : '豆卡原图',
    altUrl: bean.art_url && bean.image_url ? bean.image_url : null,
    altCaption: '豆卡原图',
    toAlt: '看原图',
    toMain: '看插画',
    leftLabel: '豆卡原图',
    rightLabel: '风味插画',
    actions,
  }, mode === 'orig' && bean.art_url && bean.image_url);
}
$('lightbox').addEventListener('click', () => { $('lightbox').hidden = true; });
$('lightbox-bar').addEventListener('click', e => e.stopPropagation());
$('lightbox-switch').addEventListener('click', () => {
  if (!lightboxState) return;
  openPairLightbox(lightboxState.pair, !lightboxState.showAlt, false);
});
$('lightbox-compare-btn')?.addEventListener('click', () => {
  if (!lightboxState) return;
  openPairLightbox(lightboxState.pair, lightboxState.showAlt, !lightboxState.compareMode);
});

let editingBean = null;
function closeBeanSheet() {
  $('weight-sheet-backdrop').hidden = true;
  $('weight-sheet-backdrop').setAttribute('aria-hidden', 'true');
  editingBean = null;
}
function _updateWeightDialogPreview() {
  const prev = $('weight-rem-preview');
  if (!prev || !editingBean || (editingBean.field !== 'weight_g' && editingBean.field !== 'all')) return;
  const total = Number($('weight-input')?.value);
  const used = Number($('weight-used-input')?.value || 0);
  if (!Number.isFinite(total) || total <= 0) {
    prev.textContent = '填写整袋总量后自动计算剩余';
    prev.hidden = false;
    return;
  }
  const rem = Math.max(0, Math.round((total - (Number.isFinite(used) && used > 0 ? used : 0)) * 10) / 10);
  const dose = Number(editingBean.refDose) > 0 ? Number(editingBean.refDose) : 15;
  const cups = Math.floor(rem / dose);
  const cupStr = rem <= 0 ? '已喝完' : (cups > 0 ? `约 ${cups} 杯` : '零头豆');
  prev.textContent = `当前剩余 ${rem}g · ${cupStr}`;
  prev.hidden = false;
}
const BEAN_META_INPUTS = [
  ['name', 'bean-meta-name'],
  ['roaster', 'bean-meta-roaster'],
  ['origin', 'bean-meta-origin'],
  ['variety', 'bean-meta-variety'],
  ['process', 'bean-meta-process'],
  ['roast_level', 'bean-meta-roast-level'],
  ['notes', 'bean-meta-notes'],
];
function openBeanSheet(bean, field) {
  if (typeof isCurrentSpaceReadOnly === 'function' && isCurrentSpaceReadOnly()) return;
  if ((field === 'weight_g' || field === 'all') && typeof isOwnerLocked === 'function' && isOwnerLocked()) return;
  const isAll = field === 'all';
  const isDate = field === 'roast_date';
  const isMeta = field === 'meta';
  const showWeight = isAll || (!isDate && !isMeta);
  const showDate = isAll || isDate;
  const grid = $('weight-fields-grid');
  const wtInp = $('weight-input');
  const usedInp = $('weight-used-input');
  const dateField = $('roast-date-field');
  const dateInp = $('roast-date-input');
  const metaBox = $('bean-meta-fields');
  const prev = $('weight-rem-preview');
  if (grid) grid.hidden = !showWeight;
  if (wtInp) { wtInp.disabled = !showWeight; wtInp.hidden = !showWeight; }
  if (usedInp) { usedInp.disabled = !showWeight; usedInp.hidden = !showWeight; }
  if (dateField) dateField.hidden = !showDate;
  if (dateInp) { dateInp.disabled = !showDate; dateInp.hidden = !showDate; }
  if (metaBox) metaBox.hidden = !isMeta;
  for (const [, inpId] of BEAN_META_INPUTS) {
    const el = $(inpId);
    if (el) el.disabled = !isMeta;
  }
  if (prev) prev.hidden = !showWeight;
  const modeLabel = isMeta ? '编辑信息' : (isAll ? '豆子信息' : (isDate ? '烘焙日期' : '库存调整'));
  $('weight-sheet-title').textContent = `${bean.name || '豆子'} · ${modeLabel}`;
  $('weight-save-btn').textContent = '保存';
  const delBtn = $('bean-delete-btn');
  const canDelete = !(typeof isCurrentSpaceReadOnly === 'function' && isCurrentSpaceReadOnly())
    && !(typeof isOwnerLocked === 'function' && isOwnerLocked());
  if (delBtn) delBtn.hidden = !canDelete;
  if (isMeta) {
    for (const [key, inpId] of BEAN_META_INPUTS) {
      const el = $(inpId);
      if (el) el.value = bean[key] ?? '';
    }
  }
  if (showDate) {
    const raw = bean.roast_date ?? '';
    const m = String(raw).match(/^(\d{4})[-/.年](\d{1,2})[-/.月](\d{1,2})日?$/);
    dateInp.value = m ? [m[1], m[2].padStart(2, '0'), m[3].padStart(2, '0')].join('-') : '';
  }
  if (showWeight) {
    wtInp.value = bean.weight_g != null ? String(bean.weight_g) : '';
    usedInp.value = bean.used_g != null ? String(bean.used_g) : '0';
  }
  editingBean = {id: bean.id, field, refDose: bean.recipe?.dose_g || 15};
  if (showWeight) _updateWeightDialogPreview();
  $('weight-sheet-backdrop').hidden = false;
  $('weight-sheet-backdrop').setAttribute('aria-hidden', 'false');
  const targetInp = isMeta ? $('bean-meta-name') : (!showWeight ? dateInp : (bean.weight_g ? usedInp : wtInp));
  setTimeout(() => targetInp?.focus({preventScroll: true}), 30);
}
$('weight-input')?.addEventListener('input', _updateWeightDialogPreview);
$('weight-used-input')?.addEventListener('input', _updateWeightDialogPreview);
$('weight-sheet-close').addEventListener('click', closeBeanSheet);
$('weight-sheet-backdrop').addEventListener('click', ev => {
  if (ev.target === $('weight-sheet-backdrop')) closeBeanSheet();
});
document.addEventListener('keydown', ev => {
  if (editingBean && ev.key === 'Escape') closeBeanSheet();
});
$('weight-form').addEventListener('submit', async ev => {
  ev.preventDefault();
  if (!editingBean || $('weight-save-btn').disabled) return;
  const edit = editingBean;
  const isAll = edit.field === 'all';
  const isDate = edit.field === 'roast_date';
  const isMeta = edit.field === 'meta';
  let payload;
  if (isMeta) {
    const name = ($('bean-meta-name')?.value || '').trim();
    if (!name) {
      toast('请填写豆名');
      $('bean-meta-name')?.focus({preventScroll: true});
      return;
    }
    payload = {name};
    for (const [key, inpId] of BEAN_META_INPUTS) {
      if (key === 'name') continue;
      payload[key] = ($(inpId)?.value || '').trim();
    }
  } else if (isDate) {
    payload = {roast_date: $('roast-date-input').value};
  } else {
    const wtRaw = ($('weight-input').value || '').trim();
    const usedRaw = ($('weight-used-input').value || '').trim();
    const weightG = wtRaw ? Number(wtRaw) : null;
    const usedG = usedRaw === '' ? 0 : Number(usedRaw);
    if (weightG !== null && (!Number.isFinite(weightG) || weightG < 1 || weightG > 5000)) {
      toast('整袋总量需在 1–5000g 之间');
      return;
    }
    if (!Number.isFinite(usedG) || usedG < 0 || usedG > 5000) {
      toast('已用克重需在 0–5000g 之间');
      return;
    }
    payload = {weight_g: weightG, used_g: Math.round(usedG * 10) / 10};
    if (isAll) payload.roast_date = $('roast-date-input').value;
  }
  $('weight-save-btn').disabled = true;
  beginMutation();
  try {
    const saved = await api(`/api/beans/${edit.id}`, payload);
    upsertBeanLocal(saved);
    renderBeans(true);
    persistCurrentSnapshot();
    if (editingBean === edit) closeBeanSheet();
    toast(isMeta ? '豆卡信息已保存' : (isDate ? '烘焙日期已保存' : (isAll ? '豆子信息已更新' : '库存已更新')));
  } catch (err) {
    toast(err.message);
  } finally {
    $('weight-save-btn').disabled = false;
    endMutation();
  }
});
$('bean-delete-btn')?.addEventListener('click', async () => {
  if (!editingBean || $('bean-delete-btn').disabled) return;
  if ((typeof isCurrentSpaceReadOnly === 'function' && isCurrentSpaceReadOnly())
      || (typeof isOwnerLocked === 'function' && isOwnerLocked())) return;
  const edit = editingBean;
  const target = beanList.find(x => x.id === edit.id);
  const beanName = target?.name || `豆子 #${edit.id}`;
  if (!confirm(`确定删除「${beanName}」吗？历史冲煮记录会保留豆名，但豆卡与图片无法恢复。`)) return;
  const delBtn = $('bean-delete-btn');
  const saveBtn = $('weight-save-btn');
  delBtn.disabled = true;
  if (saveBtn) saveBtn.disabled = true;
  beginMutation();
  try {
    const res = await api(`/api/beans/${edit.id}/delete`, {});
    if (res && res._versions) applyReturnedVersions(res._versions);
    beanRecipeDoseMap.delete(edit.id);
    beanList = beanList.filter(x => x.id !== edit.id);
    const nextActive = res?.active_bean || null;
    for (const x of beanList) x.active = Boolean(nextActive && x.id === nextActive.id);
    if (nextActive) {
      const idx = beanList.findIndex(x => x.id === nextActive.id);
      if (idx >= 0) beanList[idx] = {...beanList[idx], ...nextActive};
    }
    if (lastStatus) {
      lastStatus.active_bean = nextActive;
      if (lastStatus.stats) lastStatus.stats.beans = beanList.length;
    }
    if ($('bean-count')) $('bean-count').textContent = String(beanList.length);
    if (typeof renderActiveBeanPills === 'function') renderActiveBeanPills(nextActive);
    if (typeof brews !== 'undefined' && Array.isArray(brews)) {
      for (const br of brews) {
        if (br.bean_id === edit.id) {
          if (!br.bean) br.bean = beanName;
          br.bean_id = null;
        }
      }
    }
    if (typeof current !== 'undefined' && current && current.bean_id === edit.id) {
      if (!current.bean) current.bean = beanName;
      current.bean_id = null;
      current.bean_card = null;
    }
    if (typeof detailCache !== 'undefined' && detailCache) {
      for (const [bid, det] of detailCache.entries()) {
        if (det && det.bean_id === edit.id) {
          if (!det.bean) det.bean = beanName;
          det.bean_id = null;
          det.bean_card = null;
          detailCache.set(bid, det);
        }
      }
    }
    markBeansDirty();
    renderBeans(true);
    if (!dirty && current) renderBeanSelect(current.bean_id, current.bean);
    else if (!dirty) renderBeanSelect(null, '');
    persistCurrentSnapshot();
    if (editingBean === edit) closeBeanSheet();
    toast(`已删除「${beanName}」`);
  } catch (err) {
    toast(err.message || '删除失败');
  } finally {
    delBtn.disabled = false;
    if (saveBtn) saveBtn.disabled = false;
    endMutation();
  }
});

function tinyIcon(kind) {
  const s = document.createElementNS(SVG_NS, 'svg');
  s.setAttribute('class', 'ic');
  s.setAttribute('viewBox', '0 0 24 24');
  s.setAttribute('aria-hidden', 'true');
  if (kind === 'pencil') {
    for (const d of ['M17 3a2.83 2.83 0 1 1 4 4L7.5 20.5 2 22l1.5-5.5Z', 'M15 5l4 4']) {
      const p = document.createElementNS(SVG_NS, 'path'); p.setAttribute('d', d); s.append(p);
    }
  } else if (kind === 'chevron') {
    const p = document.createElementNS(SVG_NS, 'path'); p.setAttribute('d', 'm6 9 6 6 6-6'); s.append(p);
  } else if (kind === 'refresh') {
    const p = document.createElementNS(SVG_NS, 'path'); p.setAttribute('d', 'M21 12a9 9 0 1 1-2.64-6.36'); s.append(p);
    const pl = document.createElementNS(SVG_NS, 'polyline'); pl.setAttribute('points', '21 3 21 9 15 9'); s.append(pl);
  }
  return s;
}

function beanDisplayThumb(b, isArt) {
  return isArt ? (b.art_thumb_url || b.art_url) : (b.image_thumb_url || b.image_url);
}

function warmBeanThumbs() {
  for (const b of beanList.slice(0, 3)) {
    const showArt = Boolean(b.has_art && (b.show_art || !b.has_image));
    const url = beanDisplayThumb(b, showArt);
    if (url) warmImageUrl(url);
  }
}

function computeBeansSig() {
  const fSig = typeof getBeanFilterSig === 'function' ? getBeanFilterSig() : '';
  return fSig + '|' + beanList.map(b => {
    const ss = b.sensory_summary;
    const sSig = ss
      ? `${ss.count}:${ss.radar_count || 0}:${(ss.layers || []).map(l => `${l.label}/${l.count}/${l.color_key || ''}/${l.brew?.id || 0}/${l.brew?.grind_eval || ''}/${Object.values(l.radar || {}).join('.')}`).join(',')}`
      : '0';
    return `${b.id}:${b.active ? 1 : 0}:${b.updated_ms || 0}:${b.show_art ? 1 : 0}:${b.weight_g ?? ''}:${b.used_g ?? ''}:${b.remaining_g ?? ''}:${b.roast_date || ''}:${b.ai_status}:${b.art_status}:${b.art_thumb_url || b.art_url || ''}:${b.image_thumb_url || b.image_url || ''}:${b.brew_count || 0}:${b.freshness_stage || ''}:${b.shared_code || ''}:${b.shared_stats?.bar_count || 0}:${b.shared_stats?.brew_count || 0}:${sSig}`;
  }).join(';');
}

const foldedBeans = new Map();
function finishedBeanCard(bean) {
  const card = element('details', 'bean-card finished-bean' + (bean.active ? ' active' : ''));
  const summary = element('summary', 'bean-fold');
  summary.append(element('strong', 'bean-name', bean.name || `豆子 #${bean.id}`),
    element('span', 'bean-roaster', `已喝完 · ${bean.brew_count} 杯`), tinyIcon('chevron'));
  card.append(summary);
  const key = `coffee_bean_folded_${bean.id}`;
  let folded = foldedBeans.get(key);
  try { folded = localStorage.getItem(key) === '1'; } catch {}
  card.open = !folded;
  card.addEventListener('toggle', () => {
    if (!card.isConnected) return;
    foldedBeans.set(key, !card.open);
    try { localStorage.setItem(key, card.open ? '0' : '1'); } catch {}
  });
  return card;
}

function renderBeans(force = false) {
  renderAdvisor(cachedAdvisor);
  const sig = computeBeansSig();
  const container = $('bean-list');
  const showSearch = beanList.length > 1;
  const filtered = (showSearch && typeof getFilteredBeans === 'function') ? getFilteredBeans(beanList) : beanList;
  $('bean-empty').hidden = beanList.length > 0;
  if ($('beans-toolbar')) $('beans-toolbar').hidden = beanList.length === 0;
  if ($('bean-scan-btn')) $('bean-scan-btn').hidden = beanList.length === 0;
  if ($('bean-search-bar')) $('bean-search-bar').hidden = !showSearch;
  if (typeof refreshEmptyFeaturedBeans === 'function') refreshEmptyFeaturedBeans();
  if ($('bean-filter-empty')) $('bean-filter-empty').hidden = !showSearch || filtered.length > 0;
  if ($('bean-match-count')) {
    $('bean-match-count').textContent = showSearch ? `显示 ${filtered.length} / ${beanList.length} 支` : '';
  }
  if (!force && sig === lastBeansSig && container.childElementCount === filtered.length) return;
  lastBeansSig = sig;

  let anchorId = null, anchorTop = null;
  if (typeof view !== 'undefined' && view === 'beans' && container.childElementCount > 0) {
    const activeCard = document.activeElement?.closest?.('.bean-card[data-bean-id]');
    if (activeCard && container.contains(activeCard)) {
      anchorId = activeCard.dataset.beanId;
      anchorTop = activeCard.getBoundingClientRect().top;
    } else if (window.scrollY > 40) {
      for (const el of container.children) {
        const id = el.dataset?.beanId;
        if (!id) continue;
        const r = el.getBoundingClientRect();
        if (r.bottom > 60) { anchorId = id; anchorTop = r.top; break; }
      }
    }
  }

  const frag = document.createDocumentFragment();
  for (const b of filtered) {
    const finished = b.remaining_g === 0 && b.weight_g > 0;
    const card = finished ? finishedBeanCard(b) : element('article', 'bean-card' + (b.active ? ' active' : ''));
    card.dataset.beanId = String(b.id);
    const head = element('div', 'bean-head');
    const showingArt = Boolean(b.has_art && (b.show_art || !b.has_image));
    const displayUrl = beanDisplayThumb(b, showingArt);
    const media = element('div', 'bean-media');
    if (displayUrl) {
      const img = element('img', 'bean-thumb');
      img.width = 72;
      img.height = 90;
      img.src = displayUrl;
      img.alt = b.name;
      img.loading = b.active ? 'eager' : 'lazy';
      img.decoding = 'async';
      if (b.active) img.fetchPriority = 'high';
      img.dataset.mode = showingArt ? 'art' : 'orig';
      img.addEventListener('click', () => openLightbox(b, img.dataset.mode));
      media.append(img);
      if (b.has_image && b.has_art) {
        const tog = element('div', 'media-toggle');
        const toggleBtns = [];
        for (const [isArtMode, label] of [[true, '插画'], [false, '原图']]) {
          const tb = document.createElement('button');
          tb.type = 'button'; tb.textContent = label;
          tb.setAttribute('aria-pressed', String(showingArt === isArtMode));
          toggleBtns.push([isArtMode, tb]);
          tb.addEventListener('click', async () => {
            const curArt = Boolean(b.show_art);
            if (curArt === isArtMode) return;
            const prevArt = curArt;
            const seq = (b._showArtSeq || 0) + 1;
            b._showArtSeq = seq;
            b.show_art = isArtMode;
            img.src = beanDisplayThumb(b, isArtMode);
            img.dataset.mode = isArtMode ? 'art' : 'orig';
            for (const [m, ob] of toggleBtns) ob.setAttribute('aria-pressed', String(m === isArtMode));
            lastBeansSig = computeBeansSig();
            persistCurrentSnapshot();
            beginMutation();
            try {
              const saved = await api(`/api/beans/${b.id}`, {show_art: isArtMode});
              if (saved && saved._versions) applyReturnedVersions(saved._versions);
              if (seq !== b._showArtSeq) return;
              if (saved && saved.id) {
                Object.assign(b, saved, {show_art: Boolean(saved.show_art), _showArtSeq: seq});
                const liveArt = Boolean(b.has_art && (b.show_art || !b.has_image));
                img.src = beanDisplayThumb(b, liveArt);
                img.dataset.mode = liveArt ? 'art' : 'orig';
                for (const [m, ob] of toggleBtns) ob.setAttribute('aria-pressed', String(m === liveArt));
                lastBeansSig = computeBeansSig();
                persistCurrentSnapshot();
              }
            } catch (err) {
              if (seq !== b._showArtSeq) return;
              b.show_art = prevArt;
              img.src = beanDisplayThumb(b, prevArt);
              img.dataset.mode = prevArt ? 'art' : 'orig';
              for (const [m, ob] of toggleBtns) ob.setAttribute('aria-pressed', String(m === prevArt));
              lastBeansSig = computeBeansSig();
              persistCurrentSnapshot();
              toast(err.message);
            } finally {
              endMutation();
            }
          });
          tog.append(tb);
        }
        media.append(tog);
        media.append(element('span', 'bean-media-badge', showingArt ? '插画' : '原图'));
      }
    } else {
      const emptyThumb = element('button', 'bean-thumb bean-thumb-empty');
      emptyThumb.type = 'button';
      emptyThumb.setAttribute('aria-label', '上传豆卡照片');
      emptyThumb.append(svgIcon('camera', false));
      emptyThumb.addEventListener('click', () => { uploadTargetBeanId = b.id; $('bean-file').value = ''; $('bean-file').click(); });
      media.append(emptyThumb);
    }
    head.append(media);

    const info = element('div', 'bean-info');
    const topRow = element('div', 'bean-top-row');
    const titleWrap = document.createElement('div');
    if (!finished) titleWrap.append(element('h3', 'bean-name', b.name || `豆子 #${b.id}`));
    if (b.roaster) titleWrap.append(element('p', 'bean-roaster', b.roaster));
    topRow.append(titleWrap);
    const topActs = element('div', 'bean-top-acts');
    const metaBtn = element('button', 'bean-meta-edit');
    metaBtn.type = 'button';
    metaBtn.setAttribute('aria-label', '编辑豆卡信息');
    metaBtn.title = '编辑豆卡信息';
    metaBtn.append(tinyIcon('pencil'));
    metaBtn.addEventListener('click', () => openBeanSheet(b, 'meta'));
    topActs.append(metaBtn);
    if (b.active) {
      topActs.append(element('span', 'bean-active-tag', '在喝'));
    } else {
      const actBtn = element('button', 'bean-set-active-btn', '设为在喝');
      actBtn.type = 'button';
      actBtn.addEventListener('click', async () => {
        const prevActiveId = beanList.find(x => x.active)?.id || null;
        for (const x of beanList) x.active = x.id === b.id;
        if (lastStatus) lastStatus.active_bean = b;
        if (typeof renderActiveBeanPills === 'function') renderActiveBeanPills(b);
        markBeansDirty();
        renderBeans(true);
        if (!dirty && current) renderBeanSelect(current.bean_id, current.bean);
        persistCurrentSnapshot();
        toast(`已将「${b.name}」设为正在喝`);
        beginMutation();
        try {
          const saved = await api(`/api/beans/${b.id}/activate`, {});
          if (saved && saved.id) {
            upsertBeanLocal(saved);
            renderBeans(true);
            persistCurrentSnapshot();
          }
        } catch (err) {
          for (const x of beanList) x.active = x.id === prevActiveId;
          const prevBean = beanList.find(x => x.id === prevActiveId) || null;
          if (lastStatus) lastStatus.active_bean = prevBean;
          if (typeof renderActiveBeanPills === 'function') renderActiveBeanPills(prevBean);
          markBeansDirty();
          renderBeans(true);
          persistCurrentSnapshot();
          toast(err.message);
        } finally {
          endMutation();
        }
      });
      topActs.append(actBtn);
    }
    topRow.append(topActs);
    info.append(topRow);

    const tags = element('div', 'bean-tags');
    if (b.freshness_label) tags.append(element('span', 'bean-fresh' + (b.freshness_stage === 'declining' ? ' warn' : ''), b.freshness_label));
    for (const t of [b.origin, b.variety, b.process, b.roast_level].filter(Boolean)) tags.append(element('span', 'bean-tag', t));
    const roastDate = element('button', 'bean-tag roast-date', b.roast_date ? `烘于 ${b.roast_date}` : '烘焙日期');
    roastDate.type = 'button';
    roastDate.setAttribute('aria-label', b.roast_date ? `编辑烘焙日期，当前 ${b.roast_date}` : '填写烘焙日期');
    roastDate.append(tinyIcon('pencil'));
    roastDate.addEventListener('click', () => openBeanSheet(b, 'roast_date'));
    tags.append(roastDate);
    if (b.roast_date) tags.append(element('span', 'bean-tag roast-date-static', `烘于 ${b.roast_date}`));
    if (b.brew_count && !finished) tags.append(element('span', 'bean-tag', `已冲 ${b.brew_count} 杯`));
    info.append(tags);
    if (b.card_hint) info.append(element('p', 'bean-hint', b.card_hint));
    if (b.notes) info.append(element('p', 'bean-flavors', b.notes));

    const sbRow = element('div', 'bean-shared-row');
    const st = b.shared_stats;
    const isMultiBar = Boolean(st && st.bar_count >= 2);
    const hubLbl = isMultiBar
      ? `共饮 ${st.bar_count}台${st.brew_count}杯`
      : (st && st.brew_count >= 1 ? `共饮 ${st.brew_count}杯` : '共饮');
    const hubBtn = element('button', 'bean-shared-btn' + (isMultiBar ? ' multi' : ''), hubLbl);
    hubBtn.type = 'button';
    hubBtn.addEventListener('click', () => openSharedBeanSheet({beanId: b.id, title: b.name}));
    const shareBeanBtn = element('button', 'bean-share-code-btn', '分享');
    shareBeanBtn.type = 'button';
    shareBeanBtn.addEventListener('click', () => shareSameBeanLink(b, shareBeanBtn));
    sbRow.append(hubBtn, shareBeanBtn);
    info.append(sbRow);

    const stock = element('div', 'bean-stock');
    const row = element('div', 'bean-stock-row');
    const leftStock = element('span', 'bean-stock-main');
    const stockText = element('span', '', '');
    const editBtn = element('button', 'bean-wt-edit owner-only');
    editBtn.type = 'button';
    editBtn.setAttribute('aria-label', '编辑库存与烘焙日期');
    editBtn.title = '编辑库存与烘焙日期';
    editBtn.append(tinyIcon('pencil'));
    editBtn.addEventListener('click', () => openBeanSheet(b, window.innerWidth <= 760 ? 'all' : 'weight_g'));
    if (b.weight_g) {
      const pct = Math.max(0, Math.min(100, (b.remaining_g / b.weight_g) * 100));
      const low = b.remaining_g <= 35;
      const cupTag = b.remaining_cups == null ? '' : (b.remaining_cups > 0 ? ` · 约 ${b.remaining_cups} 杯` : (b.remaining_g > 0 ? ' · 零头豆' : ' · 已喝完'));
      stockText.className = low ? 'bean-stock-low' : '';
      stockText.textContent = `剩 ${b.remaining_g}g / ${b.weight_g}g` + cupTag;
      leftStock.append(stockText, editBtn);
      const stockRight = element('span', 'bean-stock-right');
      stockRight.append(element('span', '', `已用 ${b.used_g}g`));
      row.append(leftStock, stockRight);
      const bar = element('div', 'stock-bar');
      const fill = element('div', 'stock-fill' + (low ? ' low' : ''));
      fill.style.width = `${pct.toFixed(0)}%`;
      bar.append(fill);
      stock.append(row, bar);
    } else {
      leftStock.append(element('span', 'muted-sm', '未记整袋克重'), editBtn);
      const quickPills = element('span', 'bean-stock-right owner-only');
      for (const presetG of [100, 200, 227]) {
        const pb = element('button', 'bean-wt-nudge', `${presetG}g`);
        pb.type = 'button';
        pb.addEventListener('click', () => quickSaveBeanWeight(b, presetG));
        quickPills.append(pb);
      }
      row.append(leftStock, quickPills);
      stock.append(row);
    }
    info.append(stock);
    head.append(info);
    card.append(head);

    if (b.sensory_summary && typeof buildSensorySummaryBlock === 'function') {
      const hasMulti = Array.isArray(b.sensory_summary.layers) && b.sensory_summary.layers.length >= 2;
      const sBlock = buildSensorySummaryBlock(b.sensory_summary, {compact: true, title: hasMulti ? '多人风味雷达' : '综合五维风味'});
      if (sBlock) card.append(sBlock);
    }

    if (b.ai_status === 'pending') {
      const p = element('div', 'ai-pending');
      p.append(element('span', 'ai-spinner'), element('span', '', '正在识别豆卡并生成专属冲煮配方...'));
      card.append(p);
    } else if (b.ai_status === 'error') {
      card.append(element('p', 'muted-sm', '豆卡识别暂未完成'));
    }
    if (b.art_status === 'pending') {
      const p = element('div', 'ai-pending');
      p.append(element('span', 'ai-spinner'), element('span', '', '正在绘制手绘风味插画（约 25 秒）...'));
      card.append(p);
    } else if (b.art_status === 'error') {
      card.append(element('p', 'muted-sm', '插画暂未生成'));
    }
    if (b.ai_status !== 'pending' && b.recipe) {
      const r = b.recipe;
      const isRecipeOpen = _mobileOpenBeanRecipes.has(b.id);
      const box = element('div', 'bean-recipe' + (isRecipeOpen ? ' mobile-open' : ''));
      const grid = element('div', 'bean-recipe-grid');
      const base = _parseRecipeMetrics(r);
      const customDose = beanRecipeDoseMap.get(b.id);
      const activeDose = (customDose && Number.isFinite(customDose) && customDose >= 5) ? customDose : base.dose;
      const scale = base.dose > 0 ? activeDose / base.dose : 1;
      const isScaled = Math.abs(activeDose - base.dose) >= 0.25;
      const scaledWater = isScaled ? Math.max(50, Math.round(base.water * scale)) : base.water;

      const rHead = element('div', 'bean-recipe-head');
      rHead.append(element('span', 'ai-next-label', b.recipe_note ? '当前推荐配方' : '起始冲煮配方'));
      const rActs = element('div', 'bean-recipe-acts');
      if (!finished && typeof openBrewTimerSheet === 'function') {
        const brewBtn = element('button', 'bean-brew-btn owner-only', isScaled ? `${activeDose}g 计时` : '去计时');
        brewBtn.type = 'button';
        brewBtn.addEventListener('click', () => {
          openBrewTimerSheet('live', {
            beanId: b.id,
            doseG: activeDose,
            tempC: base.temp,
            waterG: scaledWater,
          });
        });
        rActs.append(brewBtn);
      }
      const recalBtn = element('button', 'icon-btn recipe-rerun-btn owner-only');
      recalBtn.type = 'button';
      recalBtn.setAttribute('aria-label', '重算配方');
      recalBtn.title = '重算配方';
      recalBtn.append(tinyIcon('refresh'));
      recalBtn.addEventListener('click', () => triggerBeanAnalyze(b, '正在重算配方...'));
      rActs.append(recalBtn);

      const recipeToggle = element('button', 'bean-recipe-toggle', isRecipeOpen ? '收起' : '详情');
      recipeToggle.type = 'button';
      recipeToggle.setAttribute('aria-expanded', String(isRecipeOpen));
      recipeToggle.addEventListener('click', () => {
        const nextOpen = !box.classList.contains('mobile-open');
        box.classList.toggle('mobile-open', nextOpen);
        recipeToggle.setAttribute('aria-expanded', String(nextOpen));
        recipeToggle.textContent = nextOpen ? '收起' : '详情';
        if (nextOpen) _mobileOpenBeanRecipes.add(b.id);
        else _mobileOpenBeanRecipes.delete(b.id);
      });
      rActs.append(recipeToggle);

      rHead.append(rActs);
      box.append(rHead);

      if (b.recipe_note) box.append(element('p', 'bean-evolve-note', b.recipe_note));

      const metrics = [
        ['粉量', `${activeDose}g`, isScaled],
        ['水量', `${scaledWater}g`, isScaled],
        ['比例', r.ratio || `1:${(scaledWater / activeDose).toFixed(1)}`, false],
        ['水温', r.temp_c, false],
        ['时长', r.target_time, false],
        ['粗细', r.grind, false],
      ];
      for (const [k, v, hi] of metrics) {
        if (!v) continue;
        const sp = document.createElement('span');
        if (hi) sp.className = 'scaled-val';
        sp.append(element('b', '', v), document.createTextNode(' ' + k));
        grid.append(sp);
      }
      box.append(grid);

      const recipeBody = element('div', 'bean-recipe-body');
      if (!finished) {
        const scaler = element('div', 'bean-scaler-row');
        scaler.append(element('span', 'bean-scaler-lbl', '等比换算'));
        const stepper = element('div', 'bean-scaler-ctrl');
        const dec = element('button', 'bean-scaler-btn', '−');
        dec.type = 'button';
        dec.setAttribute('aria-label', '减少1克粉量');
        dec.addEventListener('click', () => {
          beanRecipeDoseMap.set(b.id, Math.max(6, Math.round((activeDose - 1) * 10) / 10));
          markBeansDirty();
          renderBeans(true);
        });
        const doseTag = element('span', 'bean-scaler-val', `${activeDose}g`);
        const inc = element('button', 'bean-scaler-btn', '+');
        inc.type = 'button';
        inc.setAttribute('aria-label', '增加1克粉量');
        inc.addEventListener('click', () => {
          beanRecipeDoseMap.set(b.id, Math.min(60, Math.round((activeDose + 1) * 10) / 10));
          markBeansDirty();
          renderBeans(true);
        });
        stepper.append(dec, doseTag, inc);
        scaler.append(stepper);

        if (b.remaining_g > 5 && b.remaining_g <= 40 && Math.abs(b.remaining_g - activeDose) >= 0.4) {
          const leftDose = Math.round(b.remaining_g * 10) / 10;
          const fitBtn = element('button', 'bean-fit-btn', `按余量 ${leftDose}g`);
          fitBtn.type = 'button';
          fitBtn.addEventListener('click', () => {
            beanRecipeDoseMap.set(b.id, leftDose);
            markBeansDirty();
            renderBeans(true);
          });
          scaler.append(fitBtn);
        }
        if (isScaled) {
          const rstBtn = element('button', 'bean-scaler-rst', `恢复 ${base.dose}g`);
          rstBtn.type = 'button';
          rstBtn.addEventListener('click', () => {
            beanRecipeDoseMap.delete(b.id);
            markBeansDirty();
            renderBeans(true);
          });
          scaler.append(rstBtn);
        }
        recipeBody.append(scaler);
      }

      if (r.steps?.length) {
        const ol = document.createElement('ol');
        for (const s of r.steps) ol.append(element('li', '', isScaled ? _scaleStepGrams(s, scale) : s));
        recipeBody.append(ol);
      }
      if (r.tip) recipeBody.append(element('p', 'bean-tip', r.tip));
      box.append(recipeBody);
      card.append(box);
    } else if (b.ai_status !== 'pending' && !b.recipe) {
      const retry = element('button', 'quiet-btn copy-btn', '生成配方');
      retry.type = 'button';
      retry.addEventListener('click', () => triggerBeanAnalyze(b, '正在识别豆卡并生成配方...'));
      card.append(retry);
    }
    frag.append(card);
  }
  container.replaceChildren(frag);
  if (anchorId != null && anchorTop != null) {
    const rebuilt = container.querySelector(`.bean-card[data-bean-id="${anchorId}"]`);
    if (rebuilt) {
      const delta = rebuilt.getBoundingClientRect().top - anchorTop;
      if (Math.abs(delta) > 1) window.scrollBy(0, delta);
    }
  }
}

function _sharedBeanShareUrl(code) {
  const base = location.pathname.includes('/s/')
    ? location.pathname.replace(/\/s\/[^/]+\/?$/, '/')
    : (location.pathname.endsWith('/') ? location.pathname : location.pathname + '/');
  return `${location.origin}${base}?share_bean=${encodeURIComponent(code)}`;
}

async function shareSameBeanLink(bean, btn) {
  if (!bean || !bean.id) return;
  if (btn) btn.disabled = true;
  try {
    let code = (bean.shared_code || '').trim();
    if (!code) {
      const res = await api(`/api/beans/${bean.id}/share`, {});
      code = res?.shared_code || '';
      if (res?.bean) upsertBeanLocal(res.bean);
      if (res?._versions) applyReturnedVersions(res._versions);
    }
    if (!code) throw new Error('生成同款豆链接失败');
    const url = _sharedBeanShareUrl(code);
    const txt = `同款豆「${bean.name}」共饮本，点开收进你的吧台，一起叠雷达比冲法：${url}`;
    if (typeof trackUxEvent === 'function') trackUxEvent('shared_bean_share', code);
    if (navigator.share && (navigator.maxTouchPoints > 0 || /iPhone|iPad|Android/i.test(navigator.userAgent || ''))) {
      try {
        await navigator.share({title: `同豆共饮 · ${bean.name}`, text: `同款豆「${bean.name}」共饮本`, url});
        return;
      } catch (se) {
        if (se && se.name === 'AbortError') return;
      }
    }
    if (typeof _copyTextToClipboard === 'function') {
      _copyTextToClipboard(txt, '已复制同款豆链接，直接发群里即可');
    } else if (navigator.clipboard && navigator.clipboard.writeText) {
      try {
        await navigator.clipboard.writeText(txt);
        toast('已复制同款豆链接，直接发群里即可');
      } catch {
        prompt('复制同款豆共饮链接：', txt);
      }
    } else {
      prompt('复制同款豆共饮链接：', txt);
    }
  } catch (err) {
    toast(err?.message || '分享失败，请重试');
  } finally {
    if (btn) btn.disabled = false;
  }
}

let _sbBound = false;
let _sbCurrentCode = '';
let _sbCurrentTitle = '';
const _revealedSharedBeans = new Set();

function closeSharedBeanSheet() {
  const bd = $('shared-bean-backdrop');
  if (!bd) return;
  bd.hidden = true;
  bd.setAttribute('aria-hidden', 'true');
}

function _ensureSharedBeanBound() {
  if (_sbBound) return;
  _sbBound = true;
  $('shared-bean-close')?.addEventListener('click', closeSharedBeanSheet);
  $('shared-bean-backdrop')?.addEventListener('click', ev => {
    if (ev.target === $('shared-bean-backdrop')) closeSharedBeanSheet();
  });
  $('sb-copy-link-btn')?.addEventListener('click', async () => {
    if (!_sbCurrentCode) return;
    const url = _sharedBeanShareUrl(_sbCurrentCode);
    const txt = `同款豆「${_sbCurrentTitle || '精品咖啡豆'}」共饮本，点开收进你的吧台，一起叠雷达比冲法：${url}`;
    if (typeof _copyTextToClipboard === 'function') _copyTextToClipboard(txt, '已复制同款豆链接，直接发群里即可');
    else { try { await navigator.clipboard.writeText(txt); toast('已复制同款豆链接'); } catch { prompt('复制链接：', txt); } }
  });
  document.addEventListener('keydown', ev => {
    if (ev.key === 'Escape' && $('shared-bean-backdrop') && !$('shared-bean-backdrop').hidden) closeSharedBeanSheet();
  });
}

async function importSharedBeanToCurrentSpace(code, opts = {}) {
  if (!code) return null;
  beginMutation();
  try {
    const res = await api('/api/beans/import', {shared_code: code});
    if (res?._versions) applyReturnedVersions(res._versions);
    if (res?.bean) upsertBeanLocal(res.bean);
    if (typeof trackUxEvent === 'function') trackUxEvent('shared_bean_import', code);
    if (!opts.keepOpen) closeSharedBeanSheet();
    if (!opts.stayOnView && typeof setView === 'function') setView('beans');
    renderBeans(true);
    if (lastStatus && res?.bean?.active) {
      lastStatus.active_bean = res.bean;
      if (typeof renderActiveBeanPills === 'function') renderActiveBeanPills(res.bean);
    }
    persistCurrentSnapshot();
    const nm = res?.bean?.name || '同款豆';
    if (!opts.silent) {
      toast(opts.stayOnView
        ? `已收「${nm}」，点「记第一杯」开冲`
        : (res?.already_existed ? `「${nm}」已在你的豆库，已设为正在喝` : `已将「${nm}」收进你的吧台`));
    }
    return res?.bean || null;
  } catch (err) {
    if (!opts.silent) toast(err?.message || '收豆入库失败，请重试');
    return null;
  } finally {
    endMutation();
  }
}

function _buildHubCurveSvg(curve, pourStages) {
  if (!Array.isArray(curve) || curve.length < 2) return null;
  const ns = 'http://www.w3.org/2000/svg';
  const W = 156, H = 48, padL = 4, padR = 4, padT = 5, padB = 5;
  const plotW = W - padL - padR;
  const plotH = H - padT - padB;
  const maxT = Math.max(1, ...curve.map(p => Number(p[0]) || 0));
  const maxW = Math.max(1, ...curve.map(p => Number(p[1]) || 0));
  const xOf = (t) => padL + Math.max(0, Math.min(1, t / maxT)) * plotW;
  const yOf = (w) => padT + (1 - Math.max(0, Math.min(1, w / maxW))) * plotH;

  const svg = document.createElementNS(ns, 'svg');
  svg.setAttribute('class', 'sb-rec-curve');
  svg.setAttribute('viewBox', `0 0 ${W} ${H}`);
  svg.setAttribute('role', 'img');
  svg.setAttribute('aria-label', `注水曲线，共 ${curve.length} 点`);

  const baseLine = document.createElementNS(ns, 'line');
  baseLine.setAttribute('x1', String(padL));
  baseLine.setAttribute('y1', String(H - padB));
  baseLine.setAttribute('x2', String(W - padR));
  baseLine.setAttribute('y2', String(H - padB));
  baseLine.setAttribute('stroke', '#e3e1d6');
  baseLine.setAttribute('stroke-width', '1');
  svg.append(baseLine);

  const stages = Array.isArray(pourStages) ? pourStages : [];
  stages.forEach((st, idx) => {
    const tickT = idx === 0 ? Number(st.pour_end_s || st.start_s || 0) : Number(st.start_s || 0);
    if (tickT > 0 && tickT < maxT) {
      const tx = xOf(tickT).toFixed(1);
      const tick = document.createElementNS(ns, 'line');
      tick.setAttribute('x1', tx);
      tick.setAttribute('y1', String(padT));
      tick.setAttribute('x2', tx);
      tick.setAttribute('y2', String(H - padB));
      tick.setAttribute('stroke', idx === 0 ? '#c79a63' : '#b8cab2');
      tick.setAttribute('stroke-width', '1');
      tick.setAttribute('stroke-dasharray', '2 2');
      svg.append(tick);
    }
  });

  const ptsStr = curve.map(p => `${xOf(Number(p[0]) || 0).toFixed(1)},${yOf(Number(p[1]) || 0).toFixed(1)}`);
  const firstX = xOf(Number(curve[0][0]) || 0).toFixed(1);
  const lastX = xOf(Number(curve[curve.length - 1][0]) || 0).toFixed(1);
  const area = document.createElementNS(ns, 'path');
  area.setAttribute('d', `M ${firstX},${H - padB} L ${ptsStr.join(' L ')} L ${lastX},${H - padB} Z`);
  area.setAttribute('fill', 'rgba(56, 91, 67, 0.10)');
  svg.append(area);

  const poly = document.createElementNS(ns, 'polyline');
  poly.setAttribute('points', ptsStr.join(' '));
  poly.setAttribute('fill', 'none');
  poly.setAttribute('stroke', '#385b43');
  poly.setAttribute('stroke-width', '1.75');
  poly.setAttribute('stroke-linecap', 'round');
  poly.setAttribute('stroke-linejoin', 'round');
  svg.append(poly);

  stages.forEach((st, idx) => {
    const endT = Number(st.pour_end_s || 0);
    const endW = Number(st.target_g || 0);
    if (endT > 0 && endW > 0) {
      const dot = document.createElementNS(ns, 'circle');
      dot.setAttribute('cx', xOf(endT).toFixed(1));
      dot.setAttribute('cy', yOf(endW).toFixed(1));
      dot.setAttribute('r', idx === 0 ? '2.2' : '1.9');
      dot.setAttribute('fill', idx === 0 ? '#b8763e' : '#385b43');
      svg.append(dot);
    }
  });

  return svg;
}

function _scaleHubPourStages(stages, baseWater, scaledWater, durationS) {
  if (!Array.isArray(stages) || !stages.length) return null;
  const scale = (baseWater > 0 && scaledWater > 0) ? (scaledWater / baseWater) : 1;
  const out = [];
  let prevG = 0;
  for (let i = 0; i < stages.length; i++) {
    const s = stages[i];
    const isLast = i === stages.length - 1;
    const rawTarget = Number(s.target_g || 0);
    let targetG = Math.max(prevG + 1, Math.round(rawTarget * scale));
    if (isLast && scaledWater > 0 && baseWater > 0 && Math.abs(rawTarget - baseWater) <= Math.max(4, baseWater * 0.03)) {
      targetG = Math.max(prevG + 1, Math.round(scaledWater));
    }
    const startS = Math.max(0, Math.round(Number(s.start_s || 0)));
    const pourEndS = Math.max(startS + 2, Math.round(Number(s.pour_end_s ?? s.end_s ?? (startS + 10))));
    let holdEndS = Math.max(pourEndS, Math.round(Number(s.hold_end_s ?? pourEndS)));
    if (isLast && durationS && durationS > holdEndS) holdEndS = Math.round(durationS);
    out.push({
      label: s.label || (i === 0 ? '闷蒸' : `第${i + 1}段`),
      start_s: startS,
      pour_end_s: pourEndS,
      hold_end_s: holdEndS,
      target_g: targetG,
      flow_gps: s.flow_gps ? Number((Number(s.flow_gps) * scale).toFixed(2)) : undefined,
    });
    prevG = targetG;
  }
  return out.length ? out : null;
}

function _fmtHubDose(val) {
  const n = Number(val);
  if (!Number.isFinite(n)) return '15';
  return Number.isInteger(n) ? String(n) : String(Number(n.toFixed(1)));
}

function _renderSharedBeanBody(hub) {
  const body = $('sb-body');
  if (!body) return;
  const b = hub.bean || {};
  const st = hub.stats || {};
  _sbCurrentCode = hub.shared_code || '';
  _sbCurrentTitle = b.name || '';
  if ($('sb-sheet-title')) $('sb-sheet-title').textContent = `同豆共饮 · ${b.name || '咖啡豆'}`;
  if ($('sb-copy-link-btn')) $('sb-copy-link-btn').hidden = !_sbCurrentCode;

  const frag = document.createDocumentFragment();

  // Header card: bean thumbnail + tags + cross-bar stats + one-tap import CTA
  const hero = element('div', 'sb-hero');
  const thumbUrl = b.art_url || b.image_url;
  if (thumbUrl) {
    const img = element('img', 'sb-thumb');
    img.src = thumbUrl; img.alt = b.name || '';
    hero.append(img);
  }
  const meta = element('div', 'sb-meta');
  meta.append(element('strong', 'sb-name', b.name || '同款咖啡豆'));
  const subBits = [b.roaster, b.origin, b.process, b.roast_level, b.roast_date ? `烘于 ${b.roast_date}` : ''].filter(Boolean);
  if (subBits.length) meta.append(element('span', 'sb-sub', subBits.join(' · ')));
  if (b.notes) meta.append(element('span', 'sb-notes', b.notes));
  const barsTxt = (st.bars && st.bars.length) ? `（${st.bars.slice(0, 4).join('、')}${st.bars.length > 4 ? ' 等' : ''}）` : '';
  meta.append(element('span', 'sb-stats', `${st.bar_count || 1} 间吧台 · ${st.brew_count || 0} 杯实测 · ${st.tasting_count || 0} 次五维品鉴${barsTxt}`));
  hero.append(meta);
  frag.append(hero);

  // Action bar: clone into user's bar (or claim bar & auto-import) + launch timer with recipe
  const actRow = element('div', 'sb-act-row');
  const inPersonalOwned = Boolean(typeof currentSpace !== 'undefined' && currentSpace && !currentSpace.is_main && currentSpace.is_owner);
  const mySp = typeof myOwnedSpace !== 'undefined' ? myOwnedSpace : null;
  if (!hub.already_in_space) {
    const impBtn = element('button', 'primary sb-import-btn');
    impBtn.type = 'button';
    if (inPersonalOwned) {
      impBtn.textContent = '收进豆库';
      impBtn.addEventListener('click', () => { impBtn.disabled = true; importSharedBeanToCurrentSpace(_sbCurrentCode).finally(() => { impBtn.disabled = false; }); });
    } else if (mySp && mySp.slug) {
      impBtn.textContent = '收进吧台';
      impBtn.addEventListener('click', () => {
        const base = location.pathname.includes('/s/') ? '../' : './s/';
        location.href = `${base}${encodeURIComponent(mySp.slug)}/?import_bean=${encodeURIComponent(_sbCurrentCode)}`;
      });
    } else {
      impBtn.textContent = '收进吧台';
      impBtn.addEventListener('click', () => {
        window.__pendingImportBeanCode = _sbCurrentCode;
        closeSharedBeanSheet();
        if (typeof openSpaceClaimSheet === 'function') openSpaceClaimSheet();
      });
    }
    actRow.append(impBtn);
  } else {
    actRow.append(element('span', 'sb-owned-pill', '已收豆库'));
  }

  const launchSharedTimer = async (preset) => {
    let beanId = hub.my_bean_id || null;
    if (!beanId && !hub.already_in_space && _sbCurrentCode) {
      const imported = await importSharedBeanToCurrentSpace(_sbCurrentCode, {stayOnView: true, silent: true});
      if (imported && imported.id) {
        beanId = imported.id;
        hub.my_bean_id = imported.id;
        hub.already_in_space = true;
      }
    }
    closeSharedBeanSheet();
    openBrewTimerSheet('live', {...preset, beanId});
  };

  if (b.recipe && typeof openBrewTimerSheet === 'function' && !(typeof isCurrentSpaceReadOnly === 'function' && isCurrentSpaceReadOnly())) {
    const base = _parseRecipeMetrics(b.recipe);
    const goTimer = element('button', 'quiet-btn copy-btn', '去计时');
    goTimer.type = 'button';
    goTimer.addEventListener('click', () => {
      goTimer.disabled = true;
      launchSharedTimer({doseG: base.dose, tempC: base.temp, waterG: base.water}).finally(() => { goTimer.disabled = false; });
    });
    actRow.append(goTimer);
  }
  frag.append(actRow);

  // Bidirectional radar <-> recipe card focus state
  let sBlock = null;
  let lockedRadarKey = null;
  let isHoverSync = false;
  const cardEls = [];
  const syncCardHighlight = (activeKey) => {
    for (const cardEl of cardEls) {
      const k = cardEl.dataset.radarKey || '';
      const isMatch = Boolean(activeKey && k && k === activeKey);
      const isDim = Boolean(activeKey && (!k || k !== activeKey));
      cardEl.classList.toggle('is-radar-active', isMatch);
      cardEl.classList.toggle('is-radar-dim', isDim);
    }
  };

  // Cross-bar overlaid 5D sensory radar (respect blind tasting until viewer has tasted or explicitly peeks)
  const blindHub = Boolean(
    hub.sensory_summary && hub.sensory_summary.count > 0 && !hub.viewer_has_tasted && !_revealedSharedBeans.has(_sbCurrentCode)
  );
  if (hub.sensory_summary && typeof buildSensorySummaryBlock === 'function') {
    if (blindHub) {
      const bar = element('div', 'sensory-blind-bar');
      bar.append(element('span', 'sensory-blind-text', `已有 ${hub.sensory_summary.count} 次品鉴 · 盲评后揭晓`));
      const peek = element('button', 'sensory-blind-peek', '看雷达');
      peek.type = 'button';
      peek.addEventListener('click', () => {
        _revealedSharedBeans.add(_sbCurrentCode);
        if (typeof trackUxEvent === 'function') trackUxEvent('blind_reveal', 'shared_bean');
        _renderSharedBeanBody(hub);
      });
      bar.append(peek);
      frag.append(bar);
    } else {
      sBlock = buildSensorySummaryBlock(hub.sensory_summary, {
        compact: true,
        title: '同豆五维',
        onFocusChange: (_idx, layer) => {
          const key = layer?.radar_layer_key || null;
          if (!isHoverSync) lockedRadarKey = key;
          syncCardHighlight(key);
        },
      });
      if (sBlock) frag.append(sBlock);
    }
  }

  // Multi-bar brew parameter comparison list
  const recSec = element('div', 'sb-recipes-sec');
  recSec.append(element('h4', 'sb-sec-title', `实测配方（${(hub.recipes || []).length}）`));
  const recs = Array.isArray(hub.recipes) ? hub.recipes : [];
  if (!recs.length) {
    recSec.append(element('p', 'muted-sm', '暂无实测记录，收进豆库开冲第一杯。'));
  } else {
    const list = element('div', 'sb-recipe-list');
    for (const r of recs) {
      const card = element('div', 'sb-recipe-card' + (r.liked ? ' liked' : ''));
      card.tabIndex = 0;
      const rKey = r.radar_layer_key || '';
      if (rKey) card.dataset.radarKey = rKey;

      const top = element('div', 'sb-rec-top');
      top.append(element('strong', 'sb-rec-bar', r.bar_title || '分杯'));
      const badges = element('div', 'sb-rec-badges');
      if (r.liked) badges.append(element('span', 'sb-rec-tag good', '好评'));
      for (const tl of (r.taste_labels || [])) badges.append(element('span', 'sb-rec-tag', tl));
      if (r.tendency) badges.append(element('span', 'sb-rec-tag warn', r.tendency));
      top.append(badges);
      card.append(top);

      const baseDose = Number(r.dose_g) > 0 ? Number(r.dose_g) : 15;
      const baseWater = Number(r.water_g) > 0 ? Number(r.water_g) : Math.round(baseDose * 16);
      const ratio = Number(r.ratio) > 0 ? Number(r.ratio) : Number((baseWater / baseDose).toFixed(1));
      let curDose = baseDose;

      const getScaledWater = () => (
        Math.abs(curDose - baseDose) < 0.05 ? Math.round(baseWater) : Math.round(curDose * ratio)
      );

      const mainRow = element('div', 'sb-rec-main');
      const infoCol = element('div', 'sb-rec-info');
      const paramsEl = element('div', 'sb-rec-params');
      infoCol.append(paramsEl);

      const hasStages = Array.isArray(r.pour_stages) && r.pour_stages.length > 0;
      const stagesEl = hasStages ? element('div', 'sb-rec-stages') : null;
      if (stagesEl) infoCol.append(stagesEl);

      const tr = r.triage || {};
      const trBits = [];
      if (tr.bloom_score) trBits.push(`闷蒸 ${tr.bloom_score}`);
      if (tr.flow_stability) trBits.push(`稳流 ${tr.flow_stability}`);
      if (tr.finish_cleanliness) trBits.push(`收尾 ${tr.finish_cleanliness}`);
      if (r.tasting_notes?.length) trBits.push(`风味：${r.tasting_notes.join(' / ')}`);
      if (trBits.length) infoCol.append(element('div', 'sb-rec-sub', trBits.join(' · ')));

      if (r.summary) infoCol.append(element('p', 'sb-rec-sum', r.summary));
      mainRow.append(infoCol);

      const curveSvg = _buildHubCurveSvg(r.curve, r.pour_stages);
      if (curveSvg) mainRow.append(curveSvg);
      card.append(mainRow);

      const foot = element('div', 'sb-rec-foot');
      const stepper = element('div', 'sb-dose-stepper');
      stepper.setAttribute('role', 'group');
      stepper.setAttribute('aria-label', '调整粉量');
      const decBtn = element('button', 'sb-dose-btn', '−1g');
      decBtn.type = 'button';
      decBtn.setAttribute('aria-label', '减少1g粉量');
      const doseValEl = element('span', 'sb-dose-val');
      const incBtn = element('button', 'sb-dose-btn', '+1g');
      incBtn.type = 'button';
      incBtn.setAttribute('aria-label', '增加1g粉量');
      stepper.append(decBtn, doseValEl, incBtn);
      foot.append(stepper);

      const syncScaledRecipe = () => {
        const scaledWater = getScaledWater();
        const paramBits = [`${_fmtHubDose(curDose)}g → ${scaledWater}g`];
        if (ratio) paramBits.push(`1:${ratio}`);
        if (r.temp_c) paramBits.push(`${r.temp_c}°C`);
        if (r.duration_s) paramBits.push(`${Math.floor(r.duration_s / 60)}:${String(r.duration_s % 60).padStart(2, '0')}`);
        if (r.grind_eval) paramBits.push(r.grind_eval);
        paramsEl.textContent = paramBits.join(' · ');
        doseValEl.textContent = `${_fmtHubDose(curDose)}g`;
        decBtn.disabled = curDose <= 5;
        incBtn.disabled = curDose >= 50;
        if (stagesEl) {
          const scaledStages = _scaleHubPourStages(r.pour_stages, baseWater, scaledWater, r.duration_s) || [];
          stagesEl.textContent = scaledStages.map(st => `${st.label} ${st.target_g}g`).join(' · ');
        }
      };

      decBtn.addEventListener('click', ev => {
        ev.stopPropagation();
        curDose = Math.max(5, Number((curDose - 1).toFixed(1)));
        syncScaledRecipe();
      });
      incBtn.addEventListener('click', ev => {
        ev.stopPropagation();
        curDose = Math.min(50, Number((curDose + 1).toFixed(1)));
        syncScaledRecipe();
      });
      syncScaledRecipe();

      const acts = element('div', 'sb-rec-acts');
      if (typeof openBrewTimerSheet === 'function' && !(typeof isCurrentSpaceReadOnly === 'function' && isCurrentSpaceReadOnly())) {
        const useBtn = element('button', 'quiet-btn copy-btn', '用这组冲');
        useBtn.type = 'button';
        useBtn.addEventListener('click', ev => {
          ev.stopPropagation();
          useBtn.disabled = true;
          const scaledWater = getScaledWater();
          const scaledTimeline = _scaleHubPourStages(r.pour_stages, baseWater, scaledWater, r.duration_s);
          launchSharedTimer({
            doseG: curDose,
            tempC: r.temp_c || 92,
            waterG: scaledWater,
            customTimeline: scaledTimeline,
            durationS: r.duration_s || null,
            grindEval: r.grind_eval || '',
          }).finally(() => { useBtn.disabled = false; });
        });
        acts.append(useBtn);
      }
      if (r.brew_id && r.is_current_space && typeof jumpToBrewFromBean === 'function') {
        const viewBtn = element('button', 'quiet-btn copy-btn', '看曲线 ›');
        viewBtn.type = 'button';
        viewBtn.addEventListener('click', ev => {
          ev.stopPropagation();
          closeSharedBeanSheet();
          jumpToBrewFromBean(r.brew_id);
        });
        acts.append(viewBtn);
      }
      if (acts.childElementCount) foot.append(acts);
      card.append(foot);

      // Bidirectional card -> radar focus (disabled while blindHub is active)
      if (!blindHub && sBlock && typeof sBlock.setFocusByKey === 'function' && rKey) {
        card.addEventListener('mouseenter', () => {
          isHoverSync = true;
          sBlock.setFocusByKey(rKey);
          isHoverSync = false;
        });
        card.addEventListener('mouseleave', () => {
          isHoverSync = true;
          sBlock.setFocusByKey(lockedRadarKey);
          isHoverSync = false;
        });
        card.addEventListener('focus', () => {
          isHoverSync = true;
          sBlock.setFocusByKey(rKey);
          isHoverSync = false;
        });
        card.addEventListener('blur', () => {
          isHoverSync = true;
          sBlock.setFocusByKey(lockedRadarKey);
          isHoverSync = false;
        });
        card.addEventListener('click', ev => {
          if (ev.target.closest('button')) return;
          lockedRadarKey = lockedRadarKey === rKey ? null : rKey;
          sBlock.setFocusByKey(lockedRadarKey);
        });
      }

      cardEls.push(card);
      list.append(card);
    }
    recSec.append(list);
  }
  frag.append(recSec);
  body.replaceChildren(frag);
}

async function openSharedBeanSheet({sharedCode = '', beanId = null, title = ''} = {}) {
  _ensureSharedBeanBound();
  const bd = $('shared-bean-backdrop');
  const body = $('sb-body');
  if (!bd || !body) return;
  _sbCurrentCode = sharedCode || '';
  _sbCurrentTitle = title || '';
  if ($('sb-sheet-title')) $('sb-sheet-title').textContent = title ? `同豆共饮 · ${title}` : '同豆共饮';
  if ($('sb-copy-link-btn')) $('sb-copy-link-btn').hidden = true;
  body.replaceChildren(element('div', 'ai-pending', '加载中...'));
  bd.hidden = false;
  bd.setAttribute('aria-hidden', 'false');
  if (typeof trackUxEvent === 'function') trackUxEvent('shared_bean_open', sharedCode || `bean:${beanId || 0}`);
  try {
    const endpoint = sharedCode
      ? `/api/shared-bean/${encodeURIComponent(sharedCode)}`
      : `/api/beans/${encodeURIComponent(String(beanId))}/shared`;
    const hub = await api(endpoint);
    _renderSharedBeanBody(hub);
  } catch (err) {
    body.replaceChildren(element('p', 'muted-sm', err?.message || '暂未找到该同款豆记录'));
  }
}

let _handledShareQuery = false;
function checkSharedBeanQueryParams() {
  if (_handledShareQuery) return;
  const sp = new URLSearchParams(location.search);
  const imp = (sp.get('import_bean') || '').trim().toLowerCase();
  const sh = (sp.get('share_bean') || '').trim().toLowerCase();
  if (!imp && !sh) return;
  _handledShareQuery = true;
  const cleanUrl = () => {
    try {
      const u = new URL(location.href);
      u.searchParams.delete('import_bean');
      u.searchParams.delete('share_bean');
      history.replaceState(null, '', u.pathname + u.search + u.hash);
    } catch {}
  };
  if (imp && /^[a-z0-9]{6,16}$/.test(imp)) {
    cleanUrl();
    importSharedBeanToCurrentSpace(imp);
  } else if (sh && /^[a-z0-9]{6,16}$/.test(sh)) {
    cleanUrl();
    openSharedBeanSheet({sharedCode: sh});
  }
}

async function triggerBeanAnalyze(b, msg) {
  const prevStatus = b.ai_status;
  b.ai_status = 'pending';
  markBeansDirty();
  renderBeans(true);
  toast(msg);
  abortActivePoll();
  try {
    const saved = await api(`/api/beans/${b.id}/analyze`, {});
    if (saved && saved.id) upsertBeanLocal(saved);
    pollDelayMs = 1200;
    renderBeans(true);
    persistCurrentSnapshot();
    schedulePoll(350);
  } catch (err) {
    b.ai_status = prevStatus;
    markBeansDirty();
    renderBeans(true);
    toast(err.message);
  }
}

function buildThreadFoldBar(rootId, replies) {
  const bar = element('button', 'thread-fold-bar');
  bar.type = 'button';
  const last = replies[replies.length - 1];
  const preview = ((last?.content || '').trim() || (last?.has_image ? '[照片]' : '')).slice(0, 28);
  const who = last?.author ? `${last.author}：` : '';
  const left = element('span', 'thread-fold-text');
  left.append(element('strong', '', `展开 ${replies.length} 条追问`), element('span', 'thread-fold-snip', preview ? ` · ${who}${preview}` : ''));
  const chev = document.createElementNS(SVG_NS, 'svg');
  chev.setAttribute('class', 'ic thread-fold-chev');
  chev.setAttribute('viewBox', '0 0 24 24');
  chev.setAttribute('aria-hidden', 'true');
  const pl = document.createElementNS(SVG_NS, 'polyline');
  pl.setAttribute('points', '6 9 12 15 18 9');
  chev.append(pl);
  bar.append(left, chev);
  bar.addEventListener('click', () => {
    const card = bar.closest('.comment-card');
    const top = card ? card.getBoundingClientRect().top : null;
    expandedThreads.add(rootId);
    renderComments(current?.comments || [], true, top != null ? {anchorCommentId: rootId, anchorTop: top} : null);
  });
  return bar;
}

function buildThreadReplyBox(rootId) {
  const wrap = element('div', 'thread-reply-wrap');
  const form = element('form', 'thread-reply-form');
  const fileInp = document.createElement('input');
  fileInp.type = 'file'; fileInp.accept = 'image/*'; fileInp.hidden = true;
  const inp = element('input', 'thread-reply-input');
  inp.maxLength = 500;
  inp.placeholder = '接着聊或传图问 Leon...';
  inp.setAttribute('aria-label', '回复这条品鉴');
  inp.value = activeThreadReply.draft || '';
  inp.addEventListener('input', () => { activeThreadReply.draft = inp.value; });
  const photoBtn = element('button', 'icon-btn thread-photo-btn' + (activeThreadReply.photo ? ' has-photo' : ''));
  photoBtn.type = 'button'; photoBtn.setAttribute('aria-label', '上传照片');
  photoBtn.append(svgIcon('camera', false));
  photoBtn.addEventListener('click', () => { fileInp.value = ''; fileInp.click(); });
  const sendBtn = element('button', 'send-btn thread-send-btn');
  sendBtn.type = 'submit'; sendBtn.setAttribute('aria-label', '发送回复');
  sendBtn.append(svgIcon('send', false));

  const preview = element('div', 'comment-preview thread-preview');
  const pImg = document.createElement('img');
  pImg.alt = '待上传缩略图';
  const pTxt = element('span', '', '已附照片 · 点发送让 Leon 看图');
  const pClear = element('button', 'icon-btn preview-clear');
  pClear.type = 'button'; pClear.setAttribute('aria-label', '移除照片');
  const xSvg = document.createElementNS(SVG_NS, 'svg');
  xSvg.setAttribute('class', 'ic'); xSvg.setAttribute('viewBox', '0 0 24 24'); xSvg.setAttribute('aria-hidden', 'true');
  for (const [x1, y1, x2, y2] of [[18, 6, 6, 18], [6, 6, 18, 18]]) {
    const ln = document.createElementNS(SVG_NS, 'line');
    ln.setAttribute('x1', x1); ln.setAttribute('y1', y1); ln.setAttribute('x2', x2); ln.setAttribute('y2', y2);
    xSvg.append(ln);
  }
  pClear.append(xSvg);
  pClear.addEventListener('click', () => {
    activeThreadReply.photo = null;
    fileInp.value = '';
    preview.hidden = true;
    photoBtn.classList.remove('has-photo');
  });
  preview.append(pImg, pTxt, pClear);
  if (activeThreadReply.photo) { pImg.src = activeThreadReply.photo; preview.hidden = false; }
  else { preview.hidden = true; }

  fileInp.addEventListener('change', async () => {
    const f = fileInp.files[0]; if (!f) return;
    photoBtn.disabled = true;
    preview.hidden = false;
    pImg.hidden = true;
    pTxt.textContent = '正在处理照片...';
    try {
      activeThreadReply.photo = await compressImage(f);
      pImg.src = activeThreadReply.photo;
      pImg.hidden = false;
      pTxt.textContent = '已附照片 · 点发送让 Leon 看图';
      photoBtn.classList.add('has-photo');
    } catch (err) {
      activeThreadReply.photo = null;
      preview.hidden = true;
      photoBtn.classList.remove('has-photo');
      toast(err.message);
    } finally { photoBtn.disabled = false; }
  });

  form.addEventListener('submit', e => { e.preventDefault(); submitThreadReply(rootId, inp, sendBtn); });
  form.append(fileInp, inp, photoBtn, sendBtn);
  wrap.append(form, preview);
  return {wrap, inp};
}

function applyGuestProfile(prof) {
  if (!prof || typeof prof !== 'object') return;
  guestInfo = {...guestInfo, ...prof};
  guestName = guestInfo.name || guestName;
  if (guestInfo.client_id) {
    try { localStorage.setItem(GUEST_ID_KEY, guestInfo.client_id); } catch {}
  }
  if (guestInfo.custom && guestInfo.name) {
    try { localStorage.setItem(AUTHOR_KEY, guestInfo.name); } catch {}
  }
  const lbl = $('guest-label'), btn = $('guest-btn');
  if (lbl) lbl.textContent = guestName || guestInfo.ip_name || '咖友';
  if (btn) {
    btn.classList.toggle('named', Boolean(guestInfo.custom));
    btn.title = guestInfo.custom ? `当前昵称：${guestName}` : '修改昵称';
  }
}

function closeGuestSheet() {
  const bd = $('guest-sheet-backdrop');
  if (!bd) return;
  bd.hidden = true;
  bd.setAttribute('aria-hidden', 'true');
}

function openGuestSheet() {
  const bd = $('guest-sheet-backdrop'), inp = $('guest-nick-input');
  if (!bd || !inp) return;
  inp.value = guestInfo.custom ? guestInfo.name : '';
  inp.placeholder = guestInfo.ip_name ? `当前默认：${guestInfo.ip_name}` : '例如：阿明、Helena';
  const box = $('guest-claim-box'), list = $('guest-claim-list');
  const legacy = Array.isArray(guestInfo.claimable_legacy) ? guestInfo.claimable_legacy : [];
  if (box && list) {
    list.replaceChildren();
    if (legacy.length) {
      box.hidden = false;
      for (const item of legacy) {
        const lbl = element('label', 'guest-claim-chip');
        const chk = document.createElement('input');
        chk.type = 'checkbox';
        chk.value = item.author;
        chk.checked = item.author === guestInfo.ip_name;
        lbl.append(chk, element('span', '', `${item.author} · ${item.count}条`));
        list.append(lbl);
      }
    } else {
      box.hidden = true;
    }
  }
  bd.hidden = false;
  bd.setAttribute('aria-hidden', 'false');
  setTimeout(() => { try { inp.focus({preventScroll: true}); } catch { inp.focus(); } }, 40);
}

function _renameCommentsLocal(nextName, claimSet) {
  const touched = [];
  const patchList = comments => {
    if (!Array.isArray(comments)) return;
    for (const c of comments) {
      if (c.is_mine || myCommentIds.has(c.id) || (claimSet && claimSet.has(c.author))) {
        touched.push([c, c.author, c.is_mine]);
        c.author = nextName;
        c.is_mine = true;
      }
    }
  };
  if (current) patchList(current.comments);
  for (const d of detailCache.values()) if (d !== current) patchList(d.comments);
  return touched;
}

if ($('guest-btn')) {
  $('guest-btn').addEventListener('click', openGuestSheet);
  $('guest-sheet-close').addEventListener('click', closeGuestSheet);
  $('guest-sheet-backdrop').addEventListener('click', ev => { if (ev.target === $('guest-sheet-backdrop')) closeGuestSheet(); });
  $('guest-form').addEventListener('submit', async ev => {
    ev.preventDefault();
    const nickname = ($('guest-nick-input').value || '').trim();
    const claimAuthors = [...document.querySelectorAll('#guest-claim-list input:checked')].map(el => el.value);
    const prevProf = {...guestInfo};
    const nextDisplay = nickname || guestInfo.ip_name || '咖友';
    const claimSet = new Set(claimAuthors);
    const touched = _renameCommentsLocal(nextDisplay, claimSet);
    applyGuestProfile({name: nextDisplay, custom: Boolean(nickname)});
    closeGuestSheet();
    if (current) renderComments(current.comments, true);
    persistCurrentSnapshot();
    beginMutation();
    let syncAfter = false;
    try {
      const prof = await api('/api/guest', {
        nickname,
        claim_comment_ids: [...myCommentIds],
        claim_legacy_authors: claimAuthors,
      });
      if (prof._versions) applyReturnedVersions(prof._versions);
      applyGuestProfile(prof);
      if (lastStatus) { lastStatus.guest = guestInfo; lastStatus.guest_name = guestName; }
      const n = Number(prof.updated_comments || 0);
      toast(nickname ? (n > 0 ? `昵称已设为「${prof.name}」，归并了 ${n} 条历史记录` : `昵称已设为「${prof.name}」`) : `已恢复默认名称「${prof.name}」`);
      persistCurrentSnapshot();
      if (n > 0) syncAfter = true;
    } catch (err) {
      for (const [c, oldAuth, oldMine] of touched) { c.author = oldAuth; c.is_mine = oldMine; }
      applyGuestProfile(prevProf);
      if (current) renderComments(current.comments, true);
      persistCurrentSnapshot();
      toast(err.message);
    } finally {
      endMutation();
      if (syncAfter) syncState({wait: 0});
    }
  });
}

let _featuredBeansCache = null;
let _featuredBeansLoading = false;

async function refreshEmptyFeaturedBeans() {
  const host = $('empty-featured-beans');
  const activeHost = $('empty-active-bean');
  const isPersonalOwner = Boolean(typeof currentSpace !== 'undefined' && currentSpace && !currentSpace.is_main && currentSpace.is_owner);
  const noBrews = typeof visibleBrews === 'function' ? visibleBrews().length === 0 : true;
  const hasBeans = Array.isArray(beanList) && beanList.length > 0;

  if (activeHost) {
    if (noBrews && hasBeans) {
      const b = beanList.find(x => x.active) || beanList[0];
      activeHost.replaceChildren();
      const thumb = typeof beanDisplayThumb === 'function' ? beanDisplayThumb(b, Boolean(b.has_art && (b.show_art || !b.has_image))) : null;
      const chip = element('button', 'empty-bean-chip');
      chip.type = 'button';
      if (thumb) {
        const img = element('img', 'empty-bean-chip-img');
        img.src = thumb + (thumb.includes('?') ? '&w=120' : '?w=120');
        img.alt = b.name;
        chip.append(img);
      } else {
        chip.append(element('span', 'active-dot'));
      }
      const txt = element('span', 'empty-bean-chip-txt');
      txt.append(element('small', '', '在喝'), element('strong', '', b.name || '豆子已入库'));
      chip.append(txt);
      chip.addEventListener('click', () => setView('beans'));
      activeHost.append(chip);
      activeHost.hidden = false;
    } else {
      activeHost.hidden = true;
    }
  }

  if (!host) return;
  if (!isPersonalOwner || !noBrews || hasBeans) {
    host.hidden = true;
    return;
  }
  if (_featuredBeansCache === null) {
    if (_featuredBeansLoading) return;
    _featuredBeansLoading = true;
    try {
      const res = await api('/api/shared-beans/featured');
      _featuredBeansCache = Array.isArray(res?.items) ? res.items.slice(0, 3) : [];
    } catch {
      _featuredBeansCache = [];
    } finally {
      _featuredBeansLoading = false;
    }
  }
  if (!_featuredBeansCache.length) {
    host.hidden = true;
    return;
  }
  host.replaceChildren();
  host.append(element('span', 'empty-featured-lbl', '同款豆'));
  const list = element('div', 'empty-featured-list');
  for (const item of _featuredBeansCache) {
    const row = element('div', 'empty-featured-row');
    const thumb = item.art_url || item.image_url;
    if (thumb) {
      const img = element('img', 'empty-featured-img');
      img.src = thumb + (thumb.includes('?') ? '&w=120' : '?w=120');
      img.alt = item.name;
      img.loading = 'lazy';
      row.append(img);
    }
    const info = element('div', 'empty-featured-info');
    info.append(element('strong', '', item.name));
    const sub = [item.origin, item.process].filter(Boolean).join(' · ') || item.notes;
    if (sub) info.append(element('span', '', sub));
    const btn = element('button', 'icon-btn empty-cart-btn');
    btn.type = 'button';
    btn.setAttribute('aria-label', '收进豆库');
    btn.title = '收进豆库';
    btn.innerHTML = '<svg class="ic" viewBox="0 0 24 24" aria-hidden="true"><circle cx="9" cy="20" r="1.5"/><circle cx="18" cy="20" r="1.5"/><path d="M2 3h3l2.4 11.2a2 2 0 0 0 2 1.6h8.7a2 2 0 0 0 1.9-1.5L21.5 7H6"/></svg>';
    btn.addEventListener('click', () => {
      btn.disabled = true;
      btn.classList.add('loading');
      importSharedBeanToCurrentSpace(item.shared_code, {stayOnView: true})
        .catch(() => {})
        .finally(() => { btn.disabled = false; btn.classList.remove('loading'); });
    });
    row.append(info, btn);
    list.append(row);
  }
  host.append(list);
  host.hidden = false;
}

function initEmptyBeanScanUI() {
  $('bean-empty-scan-btn')?.addEventListener('click', () => openBeanCardScanner('beans_empty'));
}

if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', initEmptyBeanScanUI, {once: true});
else queueMicrotask(initEmptyBeanScanUI);
