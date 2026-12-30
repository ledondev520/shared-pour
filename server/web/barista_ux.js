'use strict';

const PINYIN_COLLATOR = typeof Intl !== 'undefined'
  ? new Intl.Collator('zh-Hans-CN-u-co-pinyin', {sensitivity: 'base', numeric: true})
  : {compare: (a, b) => String(a).localeCompare(String(b))};

const PINYIN_ANCHORS = [
  ['A', '阿'], ['B', '八'], ['C', '嚓'], ['D', '哒'], ['E', '妸'], ['F', '发'],
  ['G', '旮'], ['H', '哈'], ['J', '讥'], ['K', '咔'], ['L', '垃'], ['M', '妈'],
  ['N', '拿'], ['O', '噢'], ['P', '啪'], ['Q', '期'], ['R', '然'], ['S', '撒'],
  ['T', '塌'], ['W', '挖'], ['X', '昔'], ['Y', '压'], ['Z', '匝'],
];

const TEMP_WHEEL_MIN = 80;
const TEMP_WHEEL_MAX = 100;
const TEMP_WHEEL_DEFAULT = 92;

const STATION_MODE_KEY = 'coffee_station_mode_v1:' + (typeof _SPACE_SCOPE !== 'undefined' ? _SPACE_SCOPE : '/');
const BREW_ROLE_KEY = 'coffee_brew_role_v1';

let brewRole = (() => {
  const sp = new URLSearchParams(location.search);
  if (location.hash === '#tasting' || sp.get('view') === 'tasting') return 'taster';
  try {
    const saved = localStorage.getItem(BREW_ROLE_KEY);
    if (saved === 'taster' || saved === 'barista') return saved;
  } catch {}
  return sp.has('brew') ? 'taster' : 'barista';
})();
let stationModePref = (() => {
  try { return localStorage.getItem(STATION_MODE_KEY) || 'auto'; }
  catch { return 'auto'; }
})();

let beanSearchQuery = '';
let beanFilterMode = 'available';
let beanSortMode = 'created';
let _tempWheelVal = TEMP_WHEEL_DEFAULT;

function pinyinInitial(str) {
  const s = String(str || '').trim();
  if (!s) return '#';
  const ch = s[0];
  if (/[A-Za-z]/.test(ch)) return ch.toUpperCase();
  if (/[0-9]/.test(ch)) return '#';
  let letter = '#';
  for (const [ltr, anchor] of PINYIN_ANCHORS) {
    if (PINYIN_COLLATOR.compare(ch, anchor) >= 0) letter = ltr;
    else break;
  }
  return letter;
}

function isBeanDepleted(b) {
  return Boolean(b && b.weight_g != null && b.weight_g > 0 && b.remaining_g != null && Number(b.remaining_g) <= 0);
}

function sortBeansCreated(list) {
  return [...(list || [])].sort((a, b) => {
    const ca = Number(a?.created_ms) || 0;
    const cb = Number(b?.created_ms) || 0;
    if (cb !== ca) return cb - ca;
    return (Number(b?.id) || 0) - (Number(a?.id) || 0);
  });
}

function sortBeansPinyin(list) {
  return [...(list || [])].sort((a, b) => {
    const la = pinyinInitial(a.name);
    const lb = pinyinInitial(b.name);
    if (la !== lb) {
      if (la === '#') return 1;
      if (lb === '#') return -1;
      return la < lb ? -1 : 1;
    }
    return PINYIN_COLLATOR.compare(a.name || '', b.name || '');
  });
}

function formatBeanOptionLabel(b) {
  let rem = '';
  if (b.weight_g != null && b.weight_g > 0 && b.remaining_g != null) {
    const r = Math.round(Number(b.remaining_g) * 10) / 10;
    rem = r <= 0 ? ' (已喝完)' : ` (剩${r}g)`;
  }
  return `${b.name}${rem}`;
}

function populateBeanSelectEl(sel, selectedId, fallbackName, emptyHint) {
  if (!sel) return;
  sel.replaceChildren();
  const none = document.createElement('option');
  none.value = '';
  none.textContent = (!selectedId && fallbackName)
    ? `${fallbackName}（未入库）`
    : (emptyHint || (beanList.length ? '不关联豆库' : '先去「豆子」拍卡'));
  sel.append(none);

  const sorted = sortBeansCreated(beanList);
  for (const b of sorted) {
    const depleted = isBeanDepleted(b);
    if (depleted && Number(selectedId) !== Number(b.id)) continue;
    const opt = document.createElement('option');
    opt.value = String(b.id);
    opt.textContent = formatBeanOptionLabel(b);
    sel.append(opt);
  }
  sel.value = selectedId ? String(selectedId) : '';
}

/* --- Hardware vs Scale-Free Station Visibility --- */
function applyStationMode(status) {
  const hasHw = Boolean(status && status.has_hardware_scale);
  const isPersonal = Boolean(status && status.space && !status.space.is_main);
  let hideManual;
  if (stationModePref === 'hardware') hideManual = true;
  else if (stationModePref === 'manual') hideManual = false;
  else hideManual = hasHw && !isPersonal;

  document.body.classList.toggle('station-hardware', hideManual);
  if (typeof updateOnboardStrip === 'function') updateOnboardStrip();
  const btn = $('station-mode-btn');
  if (btn) {
    btn.title = hideManual ? '显示手动记杯入口' : '隐藏手动记杯入口';
    btn.setAttribute('aria-pressed', String(!hideManual));
    btn.textContent = hideManual ? '手动' : '仅秤';
  }
  if ($('desk-live-idle')) $('desk-live-idle').hidden = true;
}

function toggleStationMode() {
  const currentlyHidden = document.body.classList.contains('station-hardware');
  stationModePref = currentlyHidden ? 'manual' : 'hardware';
  try { localStorage.setItem(STATION_MODE_KEY, stationModePref); } catch {}
  applyStationMode(lastStatus);
  toast(currentlyHidden ? '已显示手动记杯入口' : '已隐藏手动记杯入口');
}

function updateParamsFoldSummary(data) {
  const sum = $('params-fold-summary');
  if (!sum) return;
  const dose = ($('dose')?.value || '').trim() || (data?.dose_g != null ? String(data.dose_g) : '');
  const temp = ($('temp')?.value || '').trim() || (data?.temp_c != null ? String(data.temp_c) : '');
  const grind = ($('grind-eval')?.value || '').trim() || (data?.grind_eval || '');
  const bits = [];
  if (dose) bits.push(`${dose}g粉`);
  if (temp) bits.push(`${temp}°C`);
  if (grind) bits.push(grind);
  sum.textContent = bits.length ? `参数 · ${bits.join(' · ')}` : '调参';
}

const _paramsManualFold = new Map();

function syncMobileParamsAutoOpen(data) {
  if (!data || !data.id) return;
  const readOnly = typeof isCurrentSpaceReadOnly === 'function' && isCurrentSpaceReadOnly();
  if (readOnly) return;
  if (_paramsManualFold.has(data.id)) {
    setMobileParamsOpen(_paramsManualFold.get(data.id));
    return;
  }
  const hasTemp = data.temp_c != null && Number.isFinite(Number(data.temp_c));
  const hasGrind = Boolean(String(data.grind_eval || '').trim());
  const needsTuning = !data.practice && data.status !== 'running' && (!hasTemp || !hasGrind);
  setMobileParamsOpen(needsTuning);
}

function syncGrindBedState(data) {
  const badge = $('grind-source-badge');
  const jumpBtn = $('grind-bed-jump-btn');
  const comments = Array.isArray(data?.comments) ? data.comments : [];
  const rev = [...comments].reverse();
  const bedComment = rev.find(c => c.guide_url || c.guide_thumb_url)
    || rev.find(c => c.has_image || c.image_url);
  const bedPending = comments.some(c => (c.has_image || c.image_url) && (c.ai_reply_status === 'pending' || c.guide_status === 'pending'));
  if (badge) {
    if (bedPending) {
      badge.textContent = '判研中';
      badge.classList.add('pending');
      badge.hidden = false;
    } else if (data?.grind_source === 'bed_photo') {
      badge.textContent = '粉床反哺';
      badge.classList.remove('pending');
      badge.hidden = false;
    } else {
      badge.classList.remove('pending');
      badge.hidden = true;
    }
  }
  if (jumpBtn) {
    jumpBtn.hidden = !bedComment;
    if (bedComment) {
      jumpBtn.textContent = (bedComment.guide_url || bedComment.guide_thumb_url) ? '粉床导图' : '粉床图';
    }
  }
}

function setMobileParamsOpen(open) {
  const card = $('brew-params-card');
  const btn = $('params-fold-btn');
  const act = $('params-fold-act');
  if (!card || !btn) return;
  const next = Boolean(open);
  card.classList.toggle('mobile-open', next);
  btn.setAttribute('aria-expanded', String(next));
  if (act) act.textContent = next ? '收起' : '调参';
  if (next) _paintTempDial(_tempWheelVal);
}

/* --- Barista / Taster Role Tab inside Brew Detail --- */
function applyBrewRole(nextRole, persist = true) {
  const readOnly = typeof isCurrentSpaceReadOnly === 'function' && isCurrentSpaceReadOnly();
  const role = nextRole === 'taster' ? 'taster' : 'barista';
  brewRole = role;
  if (persist && !readOnly) {
    try { localStorage.setItem(BREW_ROLE_KEY, role); } catch {}
  }
  const detail = $('detail');
  if (detail) {
    detail.dataset.role = role;
    detail.classList.toggle('role-taster', role === 'taster');
    detail.classList.toggle('role-barista', role === 'barista');
  }
  for (const [id, key] of [['role-tab-barista', 'barista'], ['role-tab-taster', 'taster']]) {
    const el = $(id);
    if (el) {
      el.classList.toggle('selected', role === key);
      el.setAttribute('aria-pressed', String(role === key));
    }
  }
  if (role === 'barista') {
    _paintTempDial(_tempWheelVal);
    requestAnimationFrame(() => { if (typeof drawChart === 'function' && typeof current !== 'undefined' && current) drawChart(false); });
  }
  if (typeof current !== 'undefined' && current && typeof updateDetailHeader === 'function') {
    updateDetailHeader(current);
  }
}

/* --- 80–100°C Compact Rotary Temperature Dial (Default 92°C) --- */
const _DIAL_CX = 23, _DIAL_CY = 23, _DIAL_R = 18;
const _DIAL_START_DEG = 135, _DIAL_SWEEP_DEG = 270;

function _dialPolar(deg) {
  const rad = (deg * Math.PI) / 180;
  return [_DIAL_CX + _DIAL_R * Math.cos(rad), _DIAL_CY + _DIAL_R * Math.sin(rad)];
}

function _paintTempDial(val) {
  const clamped = Math.max(TEMP_WHEEL_MIN, Math.min(TEMP_WHEEL_MAX, Math.round(Number(val) || TEMP_WHEEL_DEFAULT)));
  _tempWheelVal = clamped;
  if ($('temp-wheel-val')) $('temp-wheel-val').textContent = `${clamped}°`;
  if ($('temp')) $('temp').value = String(clamped);
  const knob = $('temp-wheel-track');
  if (knob) knob.setAttribute('aria-valuenow', String(clamped));
  const frac = (clamped - TEMP_WHEEL_MIN) / (TEMP_WHEEL_MAX - TEMP_WHEEL_MIN);
  const sweep = Math.max(2, frac * _DIAL_SWEEP_DEG);
  const endDeg = _DIAL_START_DEG + sweep;
  const [sx, sy] = _dialPolar(_DIAL_START_DEG);
  const [ex, ey] = _dialPolar(endDeg);
  const large = sweep > 180 ? 1 : 0;
  const arc = $('temp-dial-arc');
  if (arc) arc.setAttribute('d', `M ${sx.toFixed(1)} ${sy.toFixed(1)} A ${_DIAL_R} ${_DIAL_R} 0 ${large} 1 ${ex.toFixed(1)} ${ey.toFixed(1)}`);
  const dot = $('temp-dial-dot');
  if (dot) { dot.setAttribute('cx', ex.toFixed(1)); dot.setAttribute('cy', ey.toFixed(1)); }
  if (typeof updateParamsFoldSummary === 'function') updateParamsFoldSummary(typeof current !== 'undefined' ? current : null);
}

function setTempWheelValue(rawVal, opts = {}) {
  const hasVal = rawVal != null && rawVal !== '' && Number.isFinite(Number(rawVal));
  const v = hasVal ? Math.max(TEMP_WHEEL_MIN, Math.min(TEMP_WHEEL_MAX, Math.round(Number(rawVal)))) : TEMP_WHEEL_DEFAULT;
  _paintTempDial(v);
  if (opts.notify && typeof onQuickParamChanged === 'function') onQuickParamChanged('temp');
}

function syncNotesFoldUI(notesText, forceOpen) {
  const drawer = $('notes-drawer');
  const btn = $('notes-toggle-btn');
  const lbl = $('notes-toggle-label');
  if (!drawer || !btn || !lbl) return;
  const txt = String(notesText || '').trim();
  if (typeof forceOpen === 'boolean') drawer.hidden = !forceOpen;
  btn.setAttribute('aria-expanded', String(!drawer.hidden));
  btn.classList.toggle('has-note', Boolean(txt));
  if (!drawer.hidden) lbl.textContent = '收起备注';
  else lbl.textContent = txt ? `备注 · ${txt.slice(0, 14)}${txt.length > 14 ? '…' : ''}` : '+ 备注';
}

function initTempWheel() {
  const knob = $('temp-wheel-track');
  if (!knob || knob.dataset.built === '1') return;
  knob.dataset.built = '1';

  let dragStartX = 0, dragStartY = 0, dragStartVal = TEMP_WHEEL_DEFAULT, dragging = false;
  knob.addEventListener('pointerdown', e => {
    dragging = true;
    dragStartX = e.clientX;
    dragStartY = e.clientY;
    dragStartVal = _tempWheelVal;
    knob.classList.add('dragging');
    try { knob.setPointerCapture(e.pointerId); } catch {}
    e.preventDefault();
  });
  knob.addEventListener('pointermove', e => {
    if (!dragging) return;
    const dx = (e.clientX - dragStartX) - (e.clientY - dragStartY) * 0.5;
    const next = Math.max(TEMP_WHEEL_MIN, Math.min(TEMP_WHEEL_MAX, Math.round(dragStartVal + dx / 10)));
    if (next !== _tempWheelVal) {
      _paintTempDial(next);
      syncBeanPresetHintUI();
    }
  });
  const endDrag = () => {
    if (!dragging) return;
    dragging = false;
    knob.classList.remove('dragging');
    if (_tempWheelVal !== dragStartVal && typeof onQuickParamChanged === 'function') onQuickParamChanged('temp');
  };
  knob.addEventListener('pointerup', endDrag);
  knob.addEventListener('pointercancel', endDrag);

  knob.addEventListener('wheel', e => {
    e.preventDefault();
    const dir = (e.deltaY || e.deltaX) > 0 ? -1 : 1;
    setTempWheelValue(_tempWheelVal + dir, {notify: true});
  }, {passive: false});

  knob.addEventListener('keydown', e => {
    if (e.key === 'ArrowRight' || e.key === 'ArrowUp') { e.preventDefault(); setTempWheelValue(_tempWheelVal + 1, {notify: true}); }
    else if (e.key === 'ArrowLeft' || e.key === 'ArrowDown') { e.preventDefault(); setTempWheelValue(_tempWheelVal - 1, {notify: true}); }
  });

  $('temp-dec-btn')?.addEventListener('click', () => setTempWheelValue(_tempWheelVal - 1, {notify: true}));
  $('temp-inc-btn')?.addEventListener('click', () => setTempWheelValue(_tempWheelVal + 1, {notify: true}));

  $('notes-toggle-btn')?.addEventListener('click', () => {
    const drawer = $('notes-drawer');
    if (!drawer) return;
    const nextOpen = drawer.hidden;
    syncNotesFoldUI($('notes')?.value || '', nextOpen);
    if (nextOpen) {
      const inp = $('notes');
      if (inp) {
        inp.focus({preventScroll: true});
        if (typeof scrollReplyInputIntoView === 'function') scrollReplyInputIntoView(inp);
      }
    }
  });
  $('notes')?.addEventListener('input', () => syncNotesFoldUI($('notes')?.value || ''));

  setTempWheelValue(TEMP_WHEEL_DEFAULT, {notify: false});
}

/* --- Bean Library Search, Filter & Pinyin Sort --- */
function getFilteredBeans(list) {
  const q = beanSearchQuery.trim().toLowerCase();
  let out = (list || []).filter(b => {
    const dep = isBeanDepleted(b);
    if (beanFilterMode === 'available' && dep) return false;
    if (beanFilterMode === 'finished' && !dep) return false;
    if (beanFilterMode === 'light' && !String(b.roast_level || '').includes('浅')) return false;
    if (beanFilterMode === 'washed' && !String(b.process || '').includes('水洗')) return false;
    if (beanFilterMode === 'natural' && !String(b.process || '').includes('日晒')) return false;
    if (q) {
      const hay = [b.name, b.roaster, b.origin, b.variety, b.process, b.roast_level, b.notes].join(' ').toLowerCase();
      if (!hay.includes(q)) return false;
    }
    return true;
  });
  if (beanSortMode === 'pinyin') {
    out = sortBeansPinyin(out);
  } else {
    out = sortBeansCreated(out);
  }
  return out;
}

function getBeanFilterSig() {
  return `${beanSearchQuery}|${beanFilterMode}|${beanSortMode}`;
}

function initBeanSearchUI() {
  const inp = $('bean-search-input');
  const clearBtn = $('bean-search-clear');
  if (inp) {
    inp.addEventListener('input', () => {
      beanSearchQuery = inp.value || '';
      if (clearBtn) clearBtn.hidden = !beanSearchQuery;
      if (typeof markBeansDirty === 'function') markBeansDirty();
      if (typeof renderBeans === 'function') renderBeans(true);
    });
  }
  if (clearBtn) {
    clearBtn.addEventListener('click', () => {
      beanSearchQuery = '';
      if (inp) inp.value = '';
      clearBtn.hidden = true;
      if (typeof markBeansDirty === 'function') markBeansDirty();
      if (typeof renderBeans === 'function') renderBeans(true);
      inp?.focus();
    });
  }
  const chips = $('bean-filter-chips');
  if (chips) {
    chips.querySelectorAll('.bean-filter-chip').forEach(btn => {
      btn.addEventListener('click', () => {
        beanFilterMode = btn.dataset.filter || 'available';
        chips.querySelectorAll('.bean-filter-chip').forEach(b => {
          const on = b.dataset.filter === beanFilterMode;
          b.classList.toggle('selected', on);
          b.setAttribute('aria-pressed', String(on));
        });
        if (typeof markBeansDirty === 'function') markBeansDirty();
        if (typeof renderBeans === 'function') renderBeans(true);
      });
    });
  }
  const sortBtn = $('bean-sort-btn');
  if (sortBtn) {
    sortBtn.textContent = beanSortMode === 'pinyin' ? '按名称' : '按添加';
    sortBtn.classList.toggle('selected', beanSortMode === 'pinyin');
    sortBtn.addEventListener('click', () => {
      beanSortMode = beanSortMode === 'pinyin' ? 'created' : 'pinyin';
      sortBtn.textContent = beanSortMode === 'pinyin' ? '按名称' : '按添加';
      sortBtn.classList.toggle('selected', beanSortMode === 'pinyin');
      if (typeof markBeansDirty === 'function') markBeansDirty();
      if (typeof renderBeans === 'function') renderBeans(true);
    });
  }
}

const GRIND_STEPS = ['极细', '偏细', '中细', '偏粗', '粗'];
const GRIND_REF_NOTES = {
  '极细': '细盐质感 · 约 0.3mm（偏细慢流）',
  '偏细': '细砂糖感 · 约 0.45mm（略细于白砂糖）',
  '中细': '标准白砂糖颗粒 · 约 0.65mm（手冲基准）',
  '偏粗': '粗砂糖感 · 约 0.85mm（略粗于白砂糖）',
  '粗': '粗海盐颗粒 · 约 1.1mm（快流清爽）',
};

function _matchGrindStep(text) {
  const s = String(text || '').trim();
  if (!s) return '';
  if (s.includes('极细') || s.includes('过细')) return '极细';
  if (s.includes('偏细') || s.includes('略细') || s.includes('稍细')) return '偏细';
  if (s.includes('中细') || s.includes('适中') || s.includes('均匀') || s.includes('常规')) return '中细';
  if (s.includes('偏粗') || s.includes('中粗') || s.includes('略粗') || s.includes('稍粗')) return '偏粗';
  if (s.includes('粗')) return '粗';
  return '';
}

function syncGrindRailUI(val) {
  const rail = $('grind-rail');
  if (!rail) return;
  const matched = _matchGrindStep(val);
  rail.querySelectorAll('.grind-step-btn').forEach(btn => {
    const on = btn.dataset.grind === matched;
    btn.classList.toggle('selected', on);
    btn.setAttribute('aria-pressed', String(on));
  });
  const note = $('grind-ref-note');
  if (note) {
    const txt = GRIND_REF_NOTES[matched] || '';
    note.textContent = txt;
    note.hidden = !txt;
  }
}

let _activeBeanPreset = null;

function _parseRecipeNum(val) {
  if (val == null || val === '') return null;
  if (typeof val === 'number') return Number.isFinite(val) && val > 0 ? val : null;
  const m = String(val).match(/(\d+(?:\.\d+)?)/);
  if (!m) return null;
  const n = Number(m[1]);
  return Number.isFinite(n) && n > 0 ? n : null;
}

function _getSelectedParamBeanId(override) {
  if (override !== undefined && override !== null && override !== '') return Number(override) || 0;
  return Number($('bean-select')?.value || 0) || 0;
}

function _collectGrindHistory(beanId, {includeCurrent = false} = {}) {
  const curId = (!includeCurrent && typeof current !== 'undefined' && current) ? Number(current.id) : 0;
  const list = typeof brews !== 'undefined' && Array.isArray(brews) ? brews : [];
  const beanGrinds = [];
  const beanSeen = new Set();
  const globalGrinds = [];
  const globalSeen = new Set();
  const histAll = [];
  const histSeen = new Set();
  for (const b of list) {
    const g = String(b?.grind_eval || '').trim();
    if (!g) continue;
    if (!histSeen.has(g)) {
      histSeen.add(g);
      histAll.push(g);
    }
    if (curId && Number(b.id) === curId) continue;
    if (beanId && Number(b.bean_id) === beanId && !beanSeen.has(g)) {
      beanSeen.add(g);
      beanGrinds.push(g);
    }
    if (!globalSeen.has(g)) {
      globalSeen.add(g);
      globalGrinds.push(g);
    }
  }
  const pills = beanGrinds.length ? beanGrinds : globalGrinds;
  const all = [];
  const allSeen = new Set();
  for (const g of [...beanGrinds, ...globalGrinds, ...histAll]) {
    if (!allSeen.has(g)) { allSeen.add(g); all.push(g); }
  }
  if (beanId && typeof beanList !== 'undefined' && Array.isArray(beanList)) {
    const found = beanList.find(b => Number(b.id) === beanId);
    const recG = String(found?.recipe?.grind || '').trim();
    if (recG && !allSeen.has(recG)) { allSeen.add(recG); all.push(recG); }
  }
  return {pills, all};
}

function _resolveBeanPreset(beanId, {includeCurrent = false} = {}) {
  if (!beanId) return null;
  const curId = (!includeCurrent && typeof current !== 'undefined' && current) ? Number(current.id) : 0;
  const list = typeof brews !== 'undefined' && Array.isArray(brews) ? brews : [];
  for (const b of list) {
    if (Number(b?.bean_id) !== beanId) continue;
    if (curId && Number(b.id) === curId) continue;
    const dose_g = _parseRecipeNum(b.dose_g);
    const temp_c = _parseRecipeNum(b.temp_c);
    const grind_eval = String(b.grind_eval || '').trim();
    if (dose_g != null || temp_c != null || grind_eval) {
      return {source: 'brew', dose_g, temp_c, grind_eval};
    }
  }
  const beans = typeof beanList !== 'undefined' && Array.isArray(beanList) ? beanList : [];
  const found = beans.find(b => Number(b.id) === beanId);
  const rec = found?.recipe;
  if (rec && typeof rec === 'object') {
    const dose_g = _parseRecipeNum(rec.dose_g);
    const temp_c = _parseRecipeNum(rec.temp_c);
    const grind_eval = String(rec.grind || '').trim();
    if (dose_g != null || temp_c != null || grind_eval) {
      return {source: 'recipe', dose_g, temp_c, grind_eval};
    }
  }
  return null;
}

function _syncGrindRecallSelected(val) {
  const wrap = $('grind-recall-pills');
  if (!wrap) return;
  const cur = String(val || '').trim();
  wrap.querySelectorAll('.grind-recall-pill').forEach(btn => {
    const on = Boolean(cur) && btn.dataset.grind === cur;
    btn.classList.toggle('selected', on);
    btn.setAttribute('aria-pressed', String(on));
  });
}

function _getBeanPresetDiff(preset) {
  if (!preset) return null;
  const curDose = _parseRecipeNum($('dose')?.value);
  const curTemp = _parseRecipeNum($('temp')?.value);
  const curGrind = String($('grind-eval')?.value || '').trim();
  const doseDiff = preset.dose_g != null && (curDose == null || Math.abs(curDose - preset.dose_g) > 0.01);
  const tempDiff = preset.temp_c != null && (curTemp == null || Math.abs(curTemp - preset.temp_c) > 0.01);
  const grindDiff = Boolean(preset.grind_eval) && curGrind !== preset.grind_eval;
  if (!doseDiff && !tempDiff && !grindDiff) return null;
  return {doseDiff, tempDiff, grindDiff};
}

function syncGrindRecallUI(beanIdOverride) {
  const beanId = _getSelectedParamBeanId(beanIdOverride);
  const {pills, all} = _collectGrindHistory(beanId);
  const dl = $('grind-history-list');
  if (dl) {
    dl.replaceChildren();
    for (const g of all) {
      const opt = document.createElement('option');
      opt.value = g;
      dl.append(opt);
    }
  }
  const wrap = $('grind-recall-pills');
  if (!wrap) {
    if (typeof _syncTimerGrindRecallUI === 'function') _syncTimerGrindRecallUI({updateDatalist: false});
    return;
  }
  wrap.replaceChildren();
  const curVal = String($('grind-eval')?.value || '').trim();
  const altPills = pills.filter(g => g !== curVal).slice(0, 3);
  if (!altPills.length) {
    wrap.hidden = true;
    if (typeof _syncTimerGrindRecallUI === 'function') _syncTimerGrindRecallUI({updateDatalist: false});
    return;
  }
  for (const g of altPills) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'grind-recall-pill';
    btn.dataset.grind = g;
    btn.textContent = g;
    btn.setAttribute('aria-pressed', 'false');
    btn.addEventListener('click', () => {
      const inp = $('grind-eval');
      if (!inp) return;
      inp.value = g;
      if ($('grind-source-badge')) $('grind-source-badge').hidden = true;
      syncGrindRailUI(g);
      _syncGrindRecallSelected(g);
      updateParamsFoldSummary(typeof current !== 'undefined' ? current : null);
      if (typeof onQuickParamChanged === 'function') onQuickParamChanged('grind');
    });
    wrap.append(btn);
  }
  wrap.hidden = false;
  if (typeof _syncTimerGrindRecallUI === 'function') _syncTimerGrindRecallUI({updateDatalist: false});
}

function syncBeanPresetHintUI(beanIdOverride) {
  const beanId = _getSelectedParamBeanId(beanIdOverride);
  const preset = _resolveBeanPreset(beanId);
  _activeBeanPreset = preset;
  const beans = typeof beanList !== 'undefined' && Array.isArray(beanList) ? beanList : [];
  const found = beanId ? beans.find(b => Number(b.id) === beanId) : null;
  const doseEl = $('dose');
  if (doseEl) {
    const phDose = preset?.dose_g ?? _parseRecipeNum(found?.recipe?.dose_g);
    doseEl.placeholder = phDose != null ? String(phDose) : '15';
  }
  const grindEl = $('grind-eval');
  if (grindEl) {
    const phGrind = preset?.grind_eval || String(found?.recipe?.grind || '').trim();
    grindEl.placeholder = phGrind || '研磨度 / 刻度';
  }
  const box = $('bean-preset-hint');
  const txt = $('bean-preset-text');
  if (!box || !txt) return;
  const diff = _getBeanPresetDiff(preset);
  if (!diff) {
    box.hidden = true;
    txt.textContent = '';
    return;
  }
  const parts = [];
  if (diff.doseDiff) parts.push(`${preset.dose_g}g`);
  if (diff.tempDiff) parts.push(`${preset.temp_c}°C`);
  if (diff.grindDiff) parts.push(preset.grind_eval);
  const prefix = preset.source === 'brew' ? '上次' : '配方';
  txt.textContent = `${prefix} ${parts.join(' · ')}`;
  box.hidden = false;
}

function applyBeanPresetHint() {
  if (!_activeBeanPreset) return;
  if (typeof current === 'undefined' || !current || current._partial) return;
  const p = _activeBeanPreset;
  const diff = _getBeanPresetDiff(p);
  if (!diff) {
    syncBeanPresetHintUI();
    return;
  }
  if (diff.doseDiff && $('dose')) $('dose').value = String(p.dose_g);
  if (diff.tempDiff && typeof setTempWheelValue === 'function') {
    setTempWheelValue(p.temp_c, {smooth: false, notify: false});
  }
  if (diff.grindDiff && $('grind-eval')) {
    $('grind-eval').value = p.grind_eval;
    syncGrindRailUI(p.grind_eval);
    _syncGrindRecallSelected(p.grind_eval);
    if ($('grind-source-badge')) $('grind-source-badge').hidden = true;
  }
  updateParamsFoldSummary(current);
  syncBeanParamHints();
  if (typeof saveCurrentBrewParams === 'function') saveCurrentBrewParams(true);
}

function syncBeanParamHints(beanIdOverride) {
  syncGrindRecallUI(beanIdOverride);
  syncBeanPresetHintUI(beanIdOverride);
}

function initGrindRailUI() {
  const inp = $('grind-eval');
  const rail = $('grind-rail');
  if (inp && !inp.dataset.grindWired) {
    inp.dataset.grindWired = '1';
    inp.addEventListener('input', () => {
      syncGrindRailUI(inp.value);
      _syncGrindRecallSelected(inp.value);
      updateParamsFoldSummary(typeof current !== 'undefined' ? current : null);
      if (typeof onQuickParamChanged === 'function') onQuickParamChanged('grind');
    });
  }
  if (rail && !rail.dataset.grindWired) {
    rail.dataset.grindWired = '1';
    rail.querySelectorAll('.grind-step-btn').forEach(btn => {
      btn.addEventListener('click', () => {
        if (!inp) return;
        const g = btn.dataset.grind || '';
        inp.value = g;
        if ($('grind-source-badge')) $('grind-source-badge').hidden = true;
        syncGrindRailUI(g);
        _syncGrindRecallSelected(g);
        updateParamsFoldSummary(typeof current !== 'undefined' ? current : null);
        if (typeof onQuickParamChanged === 'function') onQuickParamChanged('grind');
      });
    });
  }
  const applyBtn = $('bean-preset-apply');
  if (applyBtn && !applyBtn.dataset.presetWired) {
    applyBtn.dataset.presetWired = '1';
    applyBtn.addEventListener('click', applyBeanPresetHint);
  }
  const camBtn = $('grind-bed-photo-btn');
  const camFile = $('grind-bed-file');
  if (camBtn && camFile && !camBtn.dataset.grindWired) {
    camBtn.dataset.grindWired = '1';
    camBtn.addEventListener('click', () => {
      if (typeof current === 'undefined' || !current || current._partial) return;
      camFile.value = '';
      camFile.click();
    });
    camFile.addEventListener('change', async () => {
      const file = camFile.files?.[0];
      if (!file || typeof current === 'undefined' || !current || current._partial) return;
      if (typeof compressImage !== 'function' || typeof postOptimisticComment !== 'function') return;
      const lbl = camBtn.querySelector('span');
      const prevTxt = lbl ? lbl.textContent : '拍粉床';
      camBtn.disabled = true;
      if (lbl) lbl.textContent = '上传中...';
      try {
        const dataUrl = await compressImage(file);
        await postOptimisticComment({
          content: '',
          photo: dataUrl,
          btn: camBtn,
          onClear: () => { camFile.value = ''; },
          onRestore: () => {},
          okToast: '粉床照已保存，无需再点保存',
          pendingToast: '粉床照已保存，后台判研完成后自动回填研磨度',
        });
        syncGrindBedState(current);
        if (typeof saveCurrentBrewParams === 'function' && typeof dirty !== 'undefined' && dirty) {
          saveCurrentBrewParams(true);
        } else if ($('save-state')) {
          $('save-state').textContent = '粉床照已保存';
          clearTimeout($('save-state')._fadeTimer);
          $('save-state')._fadeTimer = setTimeout(() => {
            if ($('save-state')?.textContent === '粉床照已保存') $('save-state').textContent = '';
          }, 2800);
        }
      } catch (err) {
        toast(err?.message || '粉床照片上传失败，请重试');
      } finally {
        camBtn.disabled = false;
        if (lbl) lbl.textContent = prevTxt;
      }
    });
  }
  const jumpBtn = $('grind-bed-jump-btn');
  if (jumpBtn && !jumpBtn.dataset.grindWired) {
    jumpBtn.dataset.grindWired = '1';
    jumpBtn.addEventListener('click', () => {
      applyBrewRole('taster', false);
      const scrollToBed = () => {
        // Prefer the latest guide comparator on this brew (in case multiple bed photos were uploaded)
        const stages = [...document.querySelectorAll('#tasting-section .bed-wipe-stage')];
        const guides = [...document.querySelectorAll('#tasting-section .comment-guide')];
        const photos = [...document.querySelectorAll('#tasting-section .comment-photo')];
        const stage = stages[stages.length - 1] || guides[guides.length - 1] || photos[photos.length - 1];
        const card = stage?.closest('.comment-card') || $('tasting-section');
        if (!card) return;
        const fig = stage?.closest('.comment-guide') || stage || card;
        const topEl = document.querySelector('.top');
        const topSafe = (topEl ? topEl.getBoundingClientRect().height : 48) + 10;
        const tabsEl = document.querySelector('.tabs');
        const tabsFixed = tabsEl && getComputedStyle(tabsEl).position === 'fixed';
        const bottomSafe = tabsFixed ? (tabsEl.getBoundingClientRect().height + 16) : 20;
        const vh = window.innerHeight || document.documentElement.clientHeight || 720;
        const availH = Math.max(220, vh - topSafe - bottomSafe);
        const cardRect = card.getBoundingClientRect();
        const figRect = fig.getBoundingClientRect();
        let targetY;
        if (cardRect.height <= availH) {
          targetY = window.scrollY + cardRect.top - topSafe;
        } else {
          // Ensure the entire bed photo + split-wipe guide sits cleanly above bottom tabs
          targetY = window.scrollY + figRect.bottom - (vh - bottomSafe);
          const figTopY = window.scrollY + figRect.top - topSafe;
          if (figRect.height > availH) targetY = figTopY;
          else targetY = Math.min(targetY, figTopY);
        }
        window.scrollTo({top: Math.max(0, Math.round(targetY)), behavior: 'smooth'});
        fig.classList.remove('bed-jump-focus');
        void fig.offsetWidth;
        fig.classList.add('bed-jump-focus');
        clearTimeout(fig._bedFocusTimer);
        fig._bedFocusTimer = setTimeout(() => fig.classList.remove('bed-jump-focus'), 1800);
      };
      requestAnimationFrame(() => requestAnimationFrame(scrollToBed));
    });
  }
}

function initBaristaUx() {
  initTempWheel();
  initBeanSearchUI();
  initGrindRailUI();
  $('station-mode-btn')?.addEventListener('click', toggleStationMode);
  $('params-fold-btn')?.addEventListener('click', () => {
    const card = $('brew-params-card');
    if (!card) return;
    const nextOpen = !card.classList.contains('mobile-open');
    if (typeof current !== 'undefined' && current?.id) _paramsManualFold.set(current.id, nextOpen);
    setMobileParamsOpen(nextOpen);
  });
  const metricsEl = document.querySelector('.telemetry-band .metrics');
  if (metricsEl) {
    metricsEl.classList.add('editable');
    metricsEl.title = '点击快速调整粉量与水温';
    metricsEl.addEventListener('click', () => {
      if (typeof isCurrentSpaceReadOnly === 'function' && isCurrentSpaceReadOnly()) return;
      if (brewRole !== 'barista') applyBrewRole('barista', false);
      setMobileParamsOpen(true);
      $('brew-params-card')?.scrollIntoView({behavior: 'smooth', block: 'nearest'});
      $('dose')?.focus({preventScroll: true});
    });
  }
  $('role-tab-barista')?.addEventListener('click', () => { applyBrewRole('barista', true); if (typeof trackUxEvent === 'function') trackUxEvent('role_switch', 'barista'); });
  $('role-tab-taster')?.addEventListener('click', () => { applyBrewRole('taster', true); if (typeof trackUxEvent === 'function') trackUxEvent('role_switch', 'taster'); });
  window.addEventListener('hashchange', () => {
    if (location.hash === '#tasting') {
      applyBrewRole('taster', false);
      requestAnimationFrame(() => $('tasting-section')?.scrollIntoView({behavior: 'smooth', block: 'start'}));
    }
  });
  applyBrewRole(brewRole, false);
}

if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', initBaristaUx, {once: true});
else queueMicrotask(initBaristaUx);
