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
const TEMP_ITEM_W = 42;

const STATION_MODE_KEY = 'coffee_station_mode_v1:' + (typeof _SPACE_SCOPE !== 'undefined' ? _SPACE_SCOPE : '/');
const BREW_ROLE_KEY = 'coffee_brew_role_v1';

let brewRole = (() => {
  try {
    const saved = localStorage.getItem(BREW_ROLE_KEY);
    if (saved === 'taster' || saved === 'barista') return saved;
  } catch {}
  const sp = new URLSearchParams(location.search);
  if (sp.has('brew') || location.hash === '#tasting') return 'taster';
  return 'barista';
})();
let stationModePref = (() => {
  try { return localStorage.getItem(STATION_MODE_KEY) || 'auto'; }
  catch { return 'auto'; }
})();

let beanSearchQuery = '';
let beanFilterMode = 'available';
let beanSortMode = 'pinyin';
let _tempWheelVal = TEMP_WHEEL_DEFAULT;
let _tempWheelSyncing = false;
let _tempWheelScrollTimer = 0;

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

  const sorted = sortBeansPinyin(beanList);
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
  if ($('desk-live-idle') && !document.body.classList.contains('space-readonly')) {
    if (hideManual) $('desk-live-idle').textContent = '开秤即自动记杯';
    else if (isPersonal) $('desk-live-idle').textContent = '支持网页计时、补录或连蓝牙秤';
    else $('desk-live-idle').textContent = '开秤自动记杯，也可无秤计时';
  }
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
  const bSel = $('bean-select');
  const bId = bSel?.value ? Number(bSel.value) : (data?.bean_id || 0);
  const found = bId ? (beanList || []).find(b => b.id === bId) : null;
  const bName = found?.name || data?.bean || '未选豆子';
  const dose = ($('dose')?.value || '').trim() || (data?.dose_g != null ? String(data.dose_g) : '');
  const temp = ($('temp')?.value || '').trim() || (data?.temp_c != null ? String(data.temp_c) : '');
  const grind = ($('grind-eval')?.value || '').trim() || (data?.grind_eval || '');
  const bits = [bName];
  if (dose) bits.push(`${dose}g粉`);
  if (temp) bits.push(`${temp}°C`);
  if (grind) bits.push(grind);
  sum.textContent = bits.join(' · ');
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
  if (next && $('temp-wheel-track')) {
    requestAnimationFrame(() => _scrollWheelToVal(_tempWheelVal, false));
  }
}

/* --- Barista / Taster Role Tab inside Brew Detail --- */
function applyBrewRole(nextRole, persist = true) {
  const readOnly = typeof isCurrentSpaceReadOnly === 'function' && isCurrentSpaceReadOnly();
  const role = readOnly ? 'taster' : (nextRole === 'taster' ? 'taster' : 'barista');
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
  if ($('brew-role-bar')) $('brew-role-bar').hidden = readOnly;
  if (role === 'barista' && $('temp-wheel-track')) {
    requestAnimationFrame(() => _scrollWheelToVal(_tempWheelVal, false));
  }
}

/* --- 80–100°C Tactile Temperature Scroll Wheel (82–99°C Highlighted, Default 92°C) --- */
function _scrollWheelToVal(val, smooth) {
  const track = $('temp-wheel-track');
  if (!track) return;
  const clamped = Math.max(TEMP_WHEEL_MIN, Math.min(TEMP_WHEEL_MAX, Math.round(Number(val) || TEMP_WHEEL_DEFAULT)));
  const idx = clamped - TEMP_WHEEL_MIN;
  const targetLeft = idx * TEMP_ITEM_W;
  _tempWheelSyncing = true;
  track.scrollTo({left: targetLeft, behavior: smooth ? 'smooth' : 'auto'});
  clearTimeout(_tempWheelScrollTimer);
  _tempWheelScrollTimer = setTimeout(() => { _tempWheelSyncing = false; }, smooth ? 260 : 60);
}

function _paintTempWheelActive(val) {
  const track = $('temp-wheel-track');
  if (!track) return;
  const clamped = Math.max(TEMP_WHEEL_MIN, Math.min(TEMP_WHEEL_MAX, Math.round(Number(val) || TEMP_WHEEL_DEFAULT)));
  _tempWheelVal = clamped;
  if ($('temp-wheel-val')) $('temp-wheel-val').textContent = `${clamped}°C`;
  if ($('temp')) $('temp').value = String(clamped);
  updateParamsFoldSummary(typeof current !== 'undefined' ? current : null);
  track.querySelectorAll('.tw-item').forEach(el => {
    const n = Number(el.dataset.temp);
    const dist = Math.abs(n - clamped);
    el.classList.toggle('active', dist === 0);
    el.classList.toggle('near', dist === 1);
    el.setAttribute('aria-selected', String(dist === 0));
  });
}

function setTempWheelValue(rawVal, opts = {}) {
  const hasVal = rawVal != null && rawVal !== '' && Number.isFinite(Number(rawVal));
  const v = hasVal ? Math.max(TEMP_WHEEL_MIN, Math.min(TEMP_WHEEL_MAX, Math.round(Number(rawVal)))) : TEMP_WHEEL_DEFAULT;
  _paintTempWheelActive(v);
  _scrollWheelToVal(v, Boolean(opts.smooth));
  if (opts.notify && typeof onQuickParamChanged === 'function') onQuickParamChanged('temp');
}

function initTempWheel() {
  const track = $('temp-wheel-track');
  if (!track || track.dataset.built === '1') return;
  track.dataset.built = '1';
  const frag = document.createDocumentFragment();
  for (let t = TEMP_WHEEL_MIN; t <= TEMP_WHEEL_MAX; t++) {
    const btn = element('button', 'tw-item' + (t >= 82 && t <= 99 ? ' core' : ' edge'));
    btn.type = 'button';
    btn.dataset.temp = String(t);
    btn.setAttribute('role', 'option');
    btn.append(element('span', 'tw-num', String(t)), element('i', 'tw-tick'));
    btn.addEventListener('click', () => {
      setTempWheelValue(t, {smooth: true, notify: true});
    });
    frag.append(btn);
  }
  track.replaceChildren(frag);

  let snapTimer = 0;
  track.addEventListener('scroll', () => {
    if (_tempWheelSyncing) return;
    const idx = Math.max(0, Math.min(TEMP_WHEEL_MAX - TEMP_WHEEL_MIN, Math.round(track.scrollLeft / TEMP_ITEM_W)));
    const nextVal = TEMP_WHEEL_MIN + idx;
    if (nextVal !== _tempWheelVal) _paintTempWheelActive(nextVal);
    clearTimeout(snapTimer);
    snapTimer = setTimeout(() => {
      if (typeof onQuickParamChanged === 'function') onQuickParamChanged('temp');
    }, 180);
  }, {passive: true});

  track.addEventListener('wheel', e => {
    if (Math.abs(e.deltaY) > Math.abs(e.deltaX)) {
      e.preventDefault();
      const dir = e.deltaY > 0 ? 1 : -1;
      setTempWheelValue(_tempWheelVal + dir, {smooth: true, notify: true});
    }
  }, {passive: false});

  $('temp-dec-btn')?.addEventListener('click', () => setTempWheelValue(_tempWheelVal - 1, {smooth: true, notify: true}));
  $('temp-inc-btn')?.addEventListener('click', () => setTempWheelValue(_tempWheelVal + 1, {smooth: true, notify: true}));
  setTempWheelValue(TEMP_WHEEL_DEFAULT, {smooth: false, notify: false});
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
    sortBtn.addEventListener('click', () => {
      beanSortMode = beanSortMode === 'pinyin' ? 'default' : 'pinyin';
      sortBtn.textContent = beanSortMode === 'pinyin' ? '按名称' : '按入库';
      sortBtn.classList.toggle('selected', beanSortMode === 'pinyin');
      if (typeof markBeansDirty === 'function') markBeansDirty();
      if (typeof renderBeans === 'function') renderBeans(true);
    });
  }
}

function initBaristaUx() {
  initTempWheel();
  initBeanSearchUI();
  $('station-mode-btn')?.addEventListener('click', toggleStationMode);
  $('params-fold-btn')?.addEventListener('click', () => {
    const card = $('brew-params-card');
    if (card) setMobileParamsOpen(!card.classList.contains('mobile-open'));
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
  $('role-tab-barista')?.addEventListener('click', () => applyBrewRole('barista', true));
  $('role-tab-taster')?.addEventListener('click', () => applyBrewRole('taster', true));
  applyBrewRole(brewRole, false);
}

if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', initBaristaUx, {once: true});
else queueMicrotask(initBaristaUx);
