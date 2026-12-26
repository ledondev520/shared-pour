'use strict';

const TIMER_RING_R = 82;
const TIMER_RING_C = 2 * Math.PI * TIMER_RING_R;
const POUR_PRESETS = [
  {count: 1, label: '一刀流'},
  {count: 3, label: '三段式'},
  {count: 5, label: '五段法'},
  {count: 10, label: '十段法'},
];

let timerMode = 'live';
let timerRunning = false;
let timerStartAt = 0;
let timerElapsedMs = 0;
let timerRaf = 0;
let timerStages = [];
let quickPourCount = 3;
let timerSubmitting = false;

function _fmtClock(ms) {
  const sec = Math.max(0, Math.floor(ms / 1000));
  return `${Math.floor(sec / 60)}:${String(sec % 60).padStart(2, '0')}`;
}

function _selectedTimerBean() {
  const id = Number($('tm-bean-select')?.value || 0);
  return id ? (beanList || []).find(b => b.id === id) || null : null;
}

function _targetTotalWater() {
  const b = _selectedTimerBean();
  const dose = Number($('tm-dose')?.value || 0);
  if (b && b.recipe && Number(b.recipe.water_g) >= 50) return Math.round(Number(b.recipe.water_g));
  if (dose >= 5) return Math.round(dose * 16);
  return 240;
}

function _targetDurationSec() {
  const b = _selectedTimerBean();
  const txt = String(b?.recipe?.target_time || '');
  const m = txt.match(/(\d+):(\d{2})/);
  if (m) return Math.max(60, Math.min(420, Number(m[1]) * 60 + Number(m[2]) + 15));
  return 150;
}

function _getTimerRecipeMarks() {
  const b = _selectedTimerBean();
  const steps = Array.isArray(b?.recipe?.steps) ? b.recipe.steps : [];
  const total = _targetTotalWater();
  if (steps.length && typeof parseStepsToTimeline === 'function') {
    const segs = parseStepsToTimeline(steps);
    const rawMarks = [];
    for (const s of segs) {
      const g = Math.round(Number(s?.target_g || 0));
      if (g >= 10 && (!rawMarks.length || g > rawMarks[rawMarks.length - 1])) rawMarks.push(g);
    }
    if (rawMarks.length) {
      const recDose = Number(b?.recipe?.dose_g || 0);
      const curDose = Number($('tm-dose')?.value || 0);
      const scale = (recDose >= 5 && curDose >= 5 && Math.abs(curDose - recDose) >= 0.5) ? (curDose / recDose) : 1;
      return rawMarks.map(g => Math.max(10, Math.round(g * scale)));
    }
  }
  return [
    Math.round(total * 0.2),
    Math.round(total * 0.55),
    Math.round(total * 0.8),
    total,
  ];
}

function _suggestNextStageWater() {
  const total = _targetTotalWater();
  const lastG = timerStages.length ? timerStages[timerStages.length - 1].target_g : 0;
  const idx = timerStages.length;
  const marks = _getTimerRecipeMarks();
  const base = idx < marks.length ? marks[idx] : Math.min(total + 60, lastG + 40);
  if (idx === 0 && base >= 10) return base;
  return Math.max(lastG + 10, base);
}

function _renderTimerBeanSelect() {
  const sel = $('tm-bean-select');
  if (!sel) return;
  const prev = sel.value;
  const ab = (beanList || []).find(b => b.active);
  const chosenId = (prev && (beanList || []).some(b => String(b.id) === prev)) ? Number(prev) : (ab ? ab.id : '');
  if (typeof populateBeanSelectEl === 'function') {
    populateBeanSelectEl(sel, chosenId, '', (beanList && beanList.length) ? '不指定豆子（仅记参数）' : '暂无豆库（直接记一杯）');
  } else {
    sel.replaceChildren();
    const none = document.createElement('option');
    none.value = '';
    none.textContent = (beanList && beanList.length) ? '不指定豆子（仅记参数）' : '暂无豆库（直接记一杯）';
    sel.append(none);
    for (const b of (beanList || [])) {
      const opt = document.createElement('option');
      opt.value = String(b.id);
      opt.textContent = (b.active ? '[在喝] ' : '') + b.name;
      sel.append(opt);
    }
    sel.value = chosenId ? String(chosenId) : '';
  }
  _syncBeanDefaultsToTimer(!prev && !timerRunning && !timerStages.length);
}

function _updateTimerParamSummary() {
  const el = $('tm-param-summary-text');
  if (!el) return;
  const b = _selectedTimerBean();
  const dose = ($('tm-dose')?.value || '').trim();
  const temp = ($('tm-temp')?.value || '').trim();
  const notes = ($('tm-notes')?.value || '').trim();
  const parts = [];
  if (b) parts.push((b.active ? '在喝 · ' : '') + b.name);
  else parts.push('自由记杯');
  if (dose) parts.push(`${dose}g粉`);
  if (temp) parts.push(`${temp}°C`);
  if (notes) parts.push('有备注');
  el.textContent = parts.join(' · ');
}

function _setTimerParamDrawer(open) {
  const dr = $('tm-param-drawer');
  const btn = $('tm-param-summary-btn');
  if (!dr || !btn) return;
  dr.hidden = !open;
  btn.setAttribute('aria-expanded', String(Boolean(open)));
  btn.classList.toggle('open', Boolean(open));
}

function _syncBeanDefaultsToTimer(forceOverride) {
  const b = _selectedTimerBean();
  const rec = b?.recipe || null;
  if ($('tm-dose') && (forceOverride || !$('tm-dose').value)) {
    $('tm-dose').value = rec?.dose_g ? String(rec.dose_g) : '15';
  }
  if ($('tm-temp') && (forceOverride || !$('tm-temp').value)) {
    const tm = String(rec?.temp_c || '').match(/(\d+(?:\.\d+)?)/);
    $('tm-temp').value = tm ? tm[1] : '92';
  }
  if ($('qk-water') && (forceOverride || !$('qk-water').value)) {
    $('qk-water').value = String(_targetTotalWater());
  }
  if ($('tm-stage-g') && !timerRunning && !timerStages.length) {
    $('tm-stage-g').value = String(_suggestNextStageWater());
  }
  _updateTimerParamSummary();
  _renderTimerGuide();
}

function _renderTimerGuide() {
  const box = $('tm-guide-box');
  if (!box) return;
  const b = _selectedTimerBean();
  const steps = Array.isArray(b?.recipe?.steps) ? b.recipe.steps : [];
  if (!steps.length) {
    box.hidden = true;
    return;
  }
  const idx = Math.min(timerStages.length, steps.length - 1);
  box.hidden = false;
  box.replaceChildren();
  box.append(
    element('span', 'tm-guide-tag', `第 ${idx + 1} 段参考`),
    element('span', 'tm-guide-text', steps[idx]),
  );
}

function _renderQuickPresets() {
  const wrap = $('qk-preset-row');
  if (!wrap) return;
  const frag = document.createDocumentFragment();
  for (const p of POUR_PRESETS) {
    const btn = element('button', 'tm-preset-chip' + (quickPourCount === p.count ? ' selected' : ''), p.label);
    btn.type = 'button';
    btn.setAttribute('aria-pressed', String(quickPourCount === p.count));
    btn.addEventListener('click', () => {
      quickPourCount = p.count;
      _renderQuickPresets();
    });
    frag.append(btn);
  }
  wrap.replaceChildren(frag);
}

function _renderStageChips() {
  const list = $('tm-stage-list');
  if (!list) return;
  list.replaceChildren();
  const marks = _getTimerRecipeMarks();
  const total = Math.max(_targetTotalWater(), marks.length ? marks[marks.length - 1] : 0);
  const nextSuggest = _suggestNextStageWater();
  if ($('tm-stage-suggest')) $('tm-stage-suggest').textContent = `建议 ${nextSuggest}g`;
  if (!timerStages.length) {
    const firstLbl = marks.length >= 2 ? `1段闷蒸 · 建议 ${nextSuggest}g` : `第1段 · 建议 ${nextSuggest}g`;
    list.append(element('span', 'tm-stage-hint-pill', firstLbl), element('span', 'tm-stage-hint-pill', `目标总水 ${total}g`));
    return;
  }
  const frag = document.createDocumentFragment();
  timerStages.forEach((st, idx) => {
    const chip = element('div', 'tm-stage-chip');
    chip.append(
      element('strong', '', `${idx + 1}段`),
      element('span', '', `${_fmtClock(st.end_s * 1000)} ·`),
      element('em', '', `${st.target_g}g`),
    );
    const del = element('button', 'tm-stage-rm', '×');
    del.type = 'button';
    del.setAttribute('aria-label', `移除第${idx + 1}段`);
    del.addEventListener('click', () => {
      timerStages.splice(idx, 1);
      if ($('tm-stage-g')) $('tm-stage-g').value = String(_suggestNextStageWater());
      _renderStageChips();
      _renderTimerGuide();
      _paintTimerRing();
    });
    chip.append(del);
    frag.append(chip);
  });
  if (timerStages[timerStages.length - 1].target_g < total) {
    frag.append(element('span', 'tm-stage-hint-pill', `${timerStages.length + 1}段目标 ${nextSuggest}g`));
  }
  list.append(frag);
}

function _paintTimerRing() {
  const nowMs = timerRunning ? Math.max(0, Date.now() - timerStartAt) : timerElapsedMs;
  const sec = nowMs / 1000;
  const targetS = _targetDurationSec();
  const frac = Math.min(1, sec / targetS);
  const arc = $('tm-ring-progress');
  if (arc) {
    arc.setAttribute('stroke-dasharray', String(TIMER_RING_C.toFixed(1)));
    arc.setAttribute('stroke-dashoffset', String((TIMER_RING_C * (1 - frac)).toFixed(1)));
  }
  if ($('tm-clock')) $('tm-clock').textContent = _fmtClock(nowMs);
  const lastG = timerStages.length ? timerStages[timerStages.length - 1].target_g : 0;
  if ($('tm-water-now')) $('tm-water-now').textContent = `${lastG} g`;
  if ($('tm-phase-label')) {
    if (!timerRunning && nowMs === 0) $('tm-phase-label').textContent = `目标 ${_fmtClock(targetS * 1000)} · ${_targetTotalWater()}g`;
    else if (timerRunning) $('tm-phase-label').textContent = timerStages.length === 0 ? '闷蒸 / 第 1 段' : `已记 ${timerStages.length} 段 · 继续注水`;
    else $('tm-phase-label').textContent = '已暂停';
  }
  const addBtn = $('tm-stage-btn');
  if (addBtn) {
    const val = Number($('tm-stage-g')?.value || 0);
    addBtn.textContent = val > 0 ? `记这一段 (${val}g)` : '记这一段';
  }
}

function _tickTimer() {
  if (!timerRunning) return;
  _paintTimerRing();
  timerRaf = requestAnimationFrame(_tickTimer);
}

function _syncTimerControls() {
  const started = timerRunning || timerElapsedMs > 0;
  if ($('tm-start-btn')) {
    $('tm-start-btn').hidden = timerRunning;
    $('tm-start-btn').textContent = timerElapsedMs > 0 ? '继续计时' : '开始计时';
  }
  if ($('tm-stage-btn')) $('tm-stage-btn').hidden = !timerRunning;
  if ($('tm-finish-btn')) $('tm-finish-btn').hidden = !started;
  if ($('tm-reset-btn')) $('tm-reset-btn').hidden = !started;
  if ($('tm-stage-ctrl')) $('tm-stage-ctrl').classList.toggle('active', started);
}

function _resetTimerState() {
  timerRunning = false;
  timerStartAt = 0;
  timerElapsedMs = 0;
  timerStages = [];
  cancelAnimationFrame(timerRaf);
  if ($('tm-stage-g')) $('tm-stage-g').value = String(_suggestNextStageWater());
  if ($('tm-notes')) $('tm-notes').value = '';
  _updateTimerParamSummary();
  _syncTimerControls();
  _renderStageChips();
  _renderTimerGuide();
  _paintTimerRing();
}

function setTimerMode(nextMode) {
  timerMode = ['quick', 'ble'].includes(nextMode) ? nextMode : 'live';
  for (const [id, key] of [['tm-tab-live', 'live'], ['tm-tab-quick', 'quick'], ['tm-tab-ble', 'ble']]) {
    const el = $(id);
    if (el) {
      el.classList.toggle('selected', timerMode === key);
      el.setAttribute('aria-pressed', String(timerMode === key));
    }
  }
  if ($('tm-live-panel')) $('tm-live-panel').hidden = timerMode !== 'live';
  if ($('tm-quick-panel')) $('tm-quick-panel').hidden = timerMode !== 'quick';
  if ($('tm-ble-panel')) $('tm-ble-panel').hidden = timerMode !== 'ble';
  if ($('tm-sticky-footer')) $('tm-sticky-footer').hidden = timerMode !== 'live';
  if (timerMode === 'ble' && typeof renderBleUI === 'function') renderBleUI();
}

function openBrewTimerSheet(initialMode = 'live') {
  const bd = $('timer-sheet-backdrop');
  if (!bd) return;
  if (typeof isCurrentSpaceReadOnly === 'function' && isCurrentSpaceReadOnly()) {
    toast('当前为只读参观模式，解锁吧主后可记录冲煮');
    return;
  }
  _renderTimerBeanSelect();
  _renderQuickPresets();
  _setTimerParamDrawer(false);
  setTimerMode(initialMode);
  if (!timerRunning && timerElapsedMs === 0) _resetTimerState();
  else {
    _syncTimerControls();
    _renderStageChips();
    _paintTimerRing();
  }
  bd.hidden = false;
  bd.setAttribute('aria-hidden', 'false');
}

function closeBrewTimerSheet(force = false) {
  const bd = $('timer-sheet-backdrop');
  if (!bd || bd.hidden) return;
  if (timerRunning && !force && !confirm('正在计时中，确定先关闭并重置本次计时？')) return;
  if (timerRunning) _resetTimerState();
  bd.hidden = true;
  bd.setAttribute('aria-hidden', 'true');
}

async function _submitManualBrew(payload, btn) {
  if (timerSubmitting) return;
  timerSubmitting = true;
  if (btn) btn.disabled = true;
  beginMutation();
  let resumeDelay;
  try {
    const raw = await api('/api/brews/manual', payload);
    if (raw._versions) applyReturnedVersions(raw._versions);
    const norm = normalizeDetail(raw);
    const summary = {...norm};
    delete summary.points;
    delete summary.points_packed;
    delete summary.comments;
    delete summary.ai_review;
    brews = [summary, ...brews.filter(b => b.id !== norm.id)];
    const realCount = brews.filter(b => !b.practice).length;
    if ($('total-count')) $('total-count').textContent = String(realCount);
    if (lastStatus && lastStatus.stats) lastStatus.stats.total = realCount;
    if (detailIsPending(norm)) {
      lruSetDetail(norm.id, norm);
      pollDelayMs = 1200;
      resumeDelay = 350;
    } else {
      cacheDetail(norm, true);
    }
    _resetTimerState();
    closeBrewTimerSheet(true);
    if (typeof dismissOnboardStrip === 'function') dismissOnboardStrip();
    setView('all');
    setDetail(norm, true);
    renderList();
    if (payload.bean_id) lastVersions.beans = '';
    persistCurrentSnapshot();
    toast(detailIsPending(norm) ? '已记入这杯，Leon 正在复盘曲线...' : '已记入这杯手冲');
  } catch (err) {
    toast(err.message || '保存失败，请检查参数后重试');
  } finally {
    timerSubmitting = false;
    if (btn) btn.disabled = false;
    endMutation(resumeDelay);
    if (lastVersions.beans === '') syncState({wait: 0});
  }
}

function _recordTimerStage() {
  const nowS = Math.max(3, Math.round((timerRunning ? (Date.now() - timerStartAt) : timerElapsedMs) / 100) / 10);
  const gVal = Number($('tm-stage-g')?.value || 0);
  if (!Number.isFinite(gVal) || gVal < 5 || gVal > 2000) {
    toast('请填写合理的累计水量（克）');
    return;
  }
  const prev = timerStages[timerStages.length - 1];
  if (prev && gVal <= prev.target_g) {
    toast(`累计水量需大于上一段（${prev.target_g}g）`);
    return;
  }
  const startS = prev ? Math.min(nowS - 2, Math.max(prev.end_s + 2, prev.end_s + (nowS - prev.end_s) * 0.35)) : 0;
  timerStages.push({
    start_s: Math.max(0, Math.round(startS * 10) / 10),
    end_s: Math.max(startS + 2, nowS),
    target_g: Math.round(gVal * 10) / 10,
  });
  if ($('tm-stage-g')) $('tm-stage-g').value = String(_suggestNextStageWater());
  _renderStageChips();
  _renderTimerGuide();
  _paintTimerRing();
  toast(`已记第 ${timerStages.length} 段 · ${gVal}g`);
}

async function _finishLiveTimer() {
  const elapsedMs = timerRunning ? Math.max(0, Date.now() - timerStartAt) : timerElapsedMs;
  const durS = Math.round(elapsedMs / 100) / 10;
  if (durS < 15) {
    toast('计时还不到 15 秒，请再冲一会儿或切到「10 秒补录」');
    return;
  }
  timerRunning = false;
  timerElapsedMs = elapsedMs;
  cancelAnimationFrame(timerRaf);
  _syncTimerControls();
  const lastStageG = timerStages.length ? timerStages[timerStages.length - 1].target_g : 0;
  const inputG = Number($('tm-stage-g')?.value || 0);
  const finalG = lastStageG >= 30 ? lastStageG : (inputG >= 30 ? inputG : _targetTotalWater());
  const beanId = $('tm-bean-select')?.value ? Number($('tm-bean-select').value) : null;
  const doseG = $('tm-dose')?.value ? Number($('tm-dose').value) : null;
  const tempC = $('tm-temp')?.value ? Number($('tm-temp').value) : null;
  const notes = ($('tm-notes')?.value || '').trim();
  await _submitManualBrew({
    source: 'web_timer',
    duration_s: durS,
    final_g: finalG,
    dose_g: doseG,
    temp_c: tempC,
    bean_id: beanId,
    stages: timerStages,
    notes,
  }, $('tm-finish-btn'));
}

async function _submitQuickForm(e) {
  e.preventDefault();
  const mins = Number($('qk-min')?.value || 0);
  const secs = Number($('qk-sec')?.value || 0);
  const durS = Math.round((mins * 60 + secs) * 10) / 10;
  const finalG = Number($('qk-water')?.value || 0);
  if (!Number.isFinite(durS) || durS < 15 || durS > 900) {
    toast('冲煮时长需在 15 秒到 15 分钟之间');
    return;
  }
  if (!Number.isFinite(finalG) || finalG < 30 || finalG > 2000) {
    toast('总注水量需在 30g 到 2000g 之间');
    return;
  }
  const beanId = $('tm-bean-select')?.value ? Number($('tm-bean-select').value) : null;
  const doseG = $('tm-dose')?.value ? Number($('tm-dose').value) : null;
  const tempC = $('tm-temp')?.value ? Number($('tm-temp').value) : null;
  const notes = ($('qk-notes')?.value || '').trim();
  await _submitManualBrew({
    source: 'manual',
    duration_s: durS,
    final_g: finalG,
    dose_g: doseG,
    temp_c: tempC,
    bean_id: beanId,
    pour_count: quickPourCount,
    notes,
  }, $('qk-submit-btn'));
}

function initBrewTimerUI() {
  for (const id of ['desk-record-btn', 'mobile-record-btn', 'empty-record-btn']) {
    $(id)?.addEventListener('click', () => openBrewTimerSheet('live'));
  }
  $('timer-sheet-close')?.addEventListener('click', () => closeBrewTimerSheet(false));
  $('timer-sheet-backdrop')?.addEventListener('click', e => {
    if (e.target === $('timer-sheet-backdrop')) closeBrewTimerSheet(false);
  });
  $('tm-tab-live')?.addEventListener('click', () => setTimerMode('live'));
  $('tm-tab-quick')?.addEventListener('click', () => setTimerMode('quick'));
  $('tm-tab-ble')?.addEventListener('click', () => setTimerMode('ble'));
  $('tm-param-summary-btn')?.addEventListener('click', () => {
    const dr = $('tm-param-drawer');
    if (dr) _setTimerParamDrawer(dr.hidden);
  });
  $('tm-bean-select')?.addEventListener('change', () => _syncBeanDefaultsToTimer(true));
  $('tm-dose')?.addEventListener('input', () => {
    if (!timerRunning && !timerStages.length && $('tm-stage-g')) {
      $('tm-stage-g').value = String(_suggestNextStageWater());
    }
    _updateTimerParamSummary();
    _renderStageChips();
    _paintTimerRing();
  });
  $('tm-temp')?.addEventListener('input', _updateTimerParamSummary);
  $('tm-notes')?.addEventListener('input', _updateTimerParamSummary);
  $('tm-stage-g')?.addEventListener('input', () => _paintTimerRing());
  document.querySelectorAll('.tm-step-btn').forEach(btn => {
    btn.addEventListener('click', () => {
      const inp = $('tm-stage-g');
      if (!inp) return;
      const delta = Number(btn.dataset.delta || 0);
      const next = Math.max(10, Math.min(2000, Math.round((Number(inp.value || 0) + delta) * 10) / 10));
      inp.value = String(next);
      _paintTimerRing();
    });
  });
  $('tm-start-btn')?.addEventListener('click', () => {
    timerStartAt = Date.now() - timerElapsedMs;
    timerRunning = true;
    _syncTimerControls();
    _tickTimer();
  });
  $('tm-stage-btn')?.addEventListener('click', _recordTimerStage);
  $('tm-finish-btn')?.addEventListener('click', _finishLiveTimer);
  $('tm-reset-btn')?.addEventListener('click', _resetTimerState);
  $('tm-quick-panel')?.addEventListener('submit', _submitQuickForm);
}

if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', initBrewTimerUI, {once: true});
else queueMicrotask(initBrewTimerUI);
