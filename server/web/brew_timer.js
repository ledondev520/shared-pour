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
let timerFinishing = false;
let timerStartAt = 0;
let timerElapsedMs = 0;
let timerRaf = 0;
let timerStages = [];
let timerStagesAutoSeeded = false;
let timerFinishWaterDirty = false;
let timerFinishTimeDirty = false;
let quickStages = [];
let quickPourCount = 3;
let timerSubmitting = false;
let selectedCurveIdx = -1;
let tmCurveDrag = null;
let mobileLiveCurveOpen = false;
let lastCurvePaintMs = 0;
let timerCustomTimeline = null;
let timerPresetDurationS = null;
let timerWakeLock = null;
const TIMER_SESSION_KEY = 'coffee_live_timer_v1:' + (typeof _SPACE_SCOPE !== 'undefined' ? _SPACE_SCOPE : '/');

async function _acquireTimerWakeLock() {
  if (timerWakeLock || !navigator.wakeLock?.request) return;
  try {
    timerWakeLock = await navigator.wakeLock.request('screen');
    timerWakeLock.addEventListener?.('release', () => { timerWakeLock = null; });
  } catch {}
}

function _releaseTimerWakeLock() {
  if (!timerWakeLock) return;
  try { timerWakeLock.release?.(); } catch {}
  timerWakeLock = null;
}

function _saveTimerSession() {
  try {
    const active = timerRunning || timerElapsedMs > 0 || timerStages.length > 0 || timerFinishing;
    if (!active) { sessionStorage.removeItem(TIMER_SESSION_KEY); return; }
    sessionStorage.setItem(TIMER_SESSION_KEY, JSON.stringify({
      running: timerRunning,
      finishing: timerFinishing,
      startAt: timerStartAt,
      elapsedMs: timerRunning ? Math.max(0, Date.now() - timerStartAt) : timerElapsedMs,
      stages: timerStages,
      stagesAutoSeeded: timerStagesAutoSeeded,
      beanId: $('tm-bean-select')?.value || '',
      dose: $('tm-dose')?.value || '',
      temp: $('tm-temp')?.value || '',
      targetWater: $('tm-target-water')?.value || '',
      grind: $('tm-grind')?.value || '',
      notes: $('tm-notes')?.value || '',
      finWater: timerFinishing ? ($('tm-fin-water')?.value || '') : '',
      finMin: timerFinishing ? ($('tm-fin-min')?.value || '') : '',
      finSec: timerFinishing ? ($('tm-fin-sec')?.value || '') : '',
      finWaterDirty: timerFinishing ? timerFinishWaterDirty : false,
      finTimeDirty: timerFinishing ? timerFinishTimeDirty : false,
      savedAt: Date.now(),
    }));
  } catch {}
}

function _populateFinishInputs(elapsedMs, overrides = null) {
  const rawDurS = Math.round(Math.max(0, Number(elapsedMs) || 0) / 1000);
  const targetW = _targetTotalWater();
  const lastStageG = timerStages.length ? timerStages[timerStages.length - 1].target_g : 0;
  const defaultW = (lastStageG >= Math.round(targetW * 0.55) && lastStageG >= 30) ? Math.round(lastStageG) : targetW;
  const useDurS = rawDurS >= 15 ? Math.min(900, rawDurS) : _targetDurationSec();
  const finW = (overrides && overrides.finWater !== '' && overrides.finWater != null) ? String(overrides.finWater) : String(defaultW);
  const finM = (overrides && overrides.finMin !== '' && overrides.finMin != null) ? String(overrides.finMin) : String(Math.floor(useDurS / 60));
  const finS = (overrides && overrides.finSec !== '' && overrides.finSec != null) ? String(overrides.finSec) : String(useDurS % 60);
  if ($('tm-fin-water')) $('tm-fin-water').value = finW;
  if ($('tm-fin-min')) $('tm-fin-min').value = finM;
  if ($('tm-fin-sec')) $('tm-fin-sec').value = finS;
  if ($('tm-fin-hint')) {
    $('tm-fin-hint').textContent = (rawDurS === 0 || rawDurS < 15)
      ? '已按参考预填'
      : (timerStages.length ? `已含 ${timerStages.length} 段` : '可微调');
  }
}

function _restoreTimerSession(hasPreset = false) {
  try {
    const raw = sessionStorage.getItem(TIMER_SESSION_KEY);
    if (!raw) return false;
    const s = JSON.parse(raw);
    if (!s || Date.now() - Number(s.savedAt || 0) > 20 * 60 * 1000) {
      sessionStorage.removeItem(TIMER_SESSION_KEY);
      return false;
    }
    if (!hasPreset) {
      if (s.beanId && $('tm-bean-select') && (beanList || []).some(b => String(b.id) === String(s.beanId))) {
        $('tm-bean-select').value = String(s.beanId);
      }
      if (s.dose && $('tm-dose')) $('tm-dose').value = String(s.dose);
      if (s.temp && $('tm-temp')) $('tm-temp').value = String(s.temp);
      if (s.targetWater != null && $('tm-target-water')) $('tm-target-water').value = String(s.targetWater);
      if (s.grind != null && $('tm-grind')) $('tm-grind').value = String(s.grind);
      if (s.notes != null && $('tm-notes')) $('tm-notes').value = String(s.notes);
      _updateTimerParamSummary();
      _renderTimerGuide();
    }
    timerStages = Array.isArray(s.stages) ? s.stages : [];
    timerStagesAutoSeeded = Boolean(s.stagesAutoSeeded);
    timerFinishing = Boolean(s.finishing);
    timerFinishWaterDirty = Boolean(s.finWaterDirty);
    timerFinishTimeDirty = Boolean(s.finTimeDirty);
    if (s.running && s.startAt > 0 && !timerFinishing) {
      timerStartAt = Number(s.startAt);
      timerElapsedMs = Math.max(0, Date.now() - timerStartAt);
      timerRunning = true;
      _acquireTimerWakeLock();
    } else {
      timerRunning = false;
      timerElapsedMs = Math.max(0, Number(s.elapsedMs) || 0);
    }
    if (timerFinishing) {
      _populateFinishInputs(timerElapsedMs, s);
      if (!timerStages.length) {
        timerStages = _buildFinishSeedStages(_finishDurationSec(), _finishWaterG());
        timerStagesAutoSeeded = true;
      }
    }
    return timerRunning || timerElapsedMs > 0 || timerStages.length > 0 || timerFinishing;
  } catch { return false; }
}

function _fmtClock(ms) {
  const sec = Math.max(0, Math.floor(ms / 1000));
  return `${Math.floor(sec / 60)}:${String(sec % 60).padStart(2, '0')}`;
}

function _selectedTimerBean() {
  const id = Number($('tm-bean-select')?.value || 0);
  return id ? (beanList || []).find(b => b.id === id) || null : null;
}

function _targetTotalWater() {
  const customW = Number($('tm-target-water')?.value || 0);
  if (Number.isFinite(customW) && customW >= 30 && customW <= 2000) {
    return Math.round(customW);
  }
  if (Array.isArray(timerCustomTimeline) && timerCustomTimeline.length) {
    const lastG = Math.round(Number(timerCustomTimeline[timerCustomTimeline.length - 1].target_g) || 0);
    if (lastG >= 50) return lastG;
  }
  const b = _selectedTimerBean();
  const dose = Number($('tm-dose')?.value || 0);
  if (b && b.recipe && Number(b.recipe.water_g) >= 50) {
    const recWater = Number(b.recipe.water_g);
    const recDose = Number(b.recipe.dose_g || 0);
    if (recDose >= 5 && dose >= 5 && Math.abs(dose - recDose) >= 0.25) {
      return Math.max(50, Math.round(recWater * (dose / recDose)));
    }
    return Math.round(recWater);
  }
  if (dose >= 5) return Math.round(dose * 16);
  return 240;
}

function _getTimerRecipeTimeline() {
  const customW = Number($('tm-target-water')?.value || 0);
  const hasCustomW = Number.isFinite(customW) && customW >= 30 && customW <= 2000;
  const scaleToTarget = (segs, baseScale = 1) => {
    const out = [];
    let prevEnd = 0, prevG = 0;
    for (const raw of segs) {
      const tgRaw = Number(raw?.target_g || 0) * baseScale;
      if (!Number.isFinite(tgRaw) || tgRaw < 5) continue;
      const startS = Math.max(prevEnd, Math.round(Number(raw.start_s ?? prevEnd)));
      const pourEndS = Math.max(startS + 2, Math.round(Number(raw.pour_end_s ?? raw.end_s ?? (startS + 10))));
      const holdEndS = Math.max(pourEndS, Math.round(Number(raw.hold_end_s ?? pourEndS)));
      const targetG = Math.max(prevG + 1, Math.round(tgRaw));
      out.push({start_s: startS, pour_end_s: pourEndS, hold_end_s: holdEndS, target_g: targetG});
      prevEnd = holdEndS;
      prevG = targetG;
    }
    if (out.length && hasCustomW) {
      const lastG = out[out.length - 1].target_g;
      if (lastG > 0 && Math.abs(customW - lastG) >= 2) {
        const ratio = customW / lastG;
        let pg = 0;
        for (let i = 0; i < out.length; i++) {
          const g = i === out.length - 1 ? Math.round(customW) : Math.max(pg + 1, Math.round(out[i].target_g * ratio));
          out[i].target_g = g;
          pg = g;
        }
      }
    }
    return out;
  };
  if (Array.isArray(timerCustomTimeline) && timerCustomTimeline.length) {
    return scaleToTarget(timerCustomTimeline, 1);
  }
  const b = _selectedTimerBean();
  const steps = Array.isArray(b?.recipe?.steps) ? b.recipe.steps : [];
  if (steps.length && typeof parseStepsToTimeline === 'function') {
    const segs = parseStepsToTimeline(steps);
    if (segs.length) {
      const recDose = Number(b?.recipe?.dose_g || 0);
      const curDose = Number($('tm-dose')?.value || 0);
      const doseScale = (recDose >= 5 && curDose >= 5 && Math.abs(curDose - recDose) >= 0.25) ? (curDose / recDose) : 1;
      return scaleToTarget(segs, doseScale);
    }
  }
  return [];
}

function _targetDurationSec() {
  const tl = _getTimerRecipeTimeline();
  if (tl.length) {
    const last = tl[tl.length - 1];
    const endS = Math.round(Number(last.hold_end_s || last.pour_end_s || 0));
    if (endS >= 45) return Math.min(420, Math.max(endS, timerPresetDurationS || 0));
  }
  if (timerPresetDurationS && timerPresetDurationS >= 15) {
    return Math.max(45, Math.min(420, timerPresetDurationS));
  }
  const b = _selectedTimerBean();
  const txt = String(b?.recipe?.target_time || '');
  const m = txt.match(/(\d+):(\d{2})/);
  if (m) return Math.max(60, Math.min(420, Number(m[1]) * 60 + Number(m[2]) + 15));
  return 150;
}

function _getTimerRecipeMarks() {
  const tl = _getTimerRecipeTimeline();
  if (tl.length) {
    const marks = tl.map(s => Math.round(Number(s.target_g) || 0)).filter(g => g >= 10);
    if (marks.length) return marks;
  }
  const total = _targetTotalWater();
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

function _quickDurationSec() {
  const mins = Number($('qk-min')?.value || 0);
  const secs = Number($('qk-sec')?.value || 0);
  const tot = Math.round((mins * 60 + secs) * 10) / 10;
  return Number.isFinite(tot) && tot >= 20 ? Math.min(900, tot) : 140;
}

function _quickWaterG() {
  const w = Number($('qk-water')?.value || 0);
  return Number.isFinite(w) && w >= 30 ? Math.min(2000, Math.round(w)) : _targetTotalWater();
}

function _finishDurationSec() {
  const mins = Number($('tm-fin-min')?.value || 0);
  const secs = Number($('tm-fin-sec')?.value || 0);
  const tot = Math.round((mins * 60 + secs) * 10) / 10;
  return Number.isFinite(tot) && tot >= 15 ? Math.min(900, tot) : _targetDurationSec();
}

function _finishWaterG() {
  const w = Number($('tm-fin-water')?.value || 0);
  return Number.isFinite(w) && w >= 30 ? Math.min(2000, Math.round(w)) : _targetTotalWater();
}

function _buildFinishSeedStages(durationS, finalG) {
  const totalS = Math.max(15, Math.min(900, Number(durationS) || _targetDurationSec()));
  const totalG = Math.max(30, Math.min(2000, Math.round(Number(finalG) || _targetTotalWater())));
  const tl = _getTimerRecipeTimeline();
  if (tl.length) {
    const last = tl[tl.length - 1];
    const tlTotalS = Math.max(20, Number(last.hold_end_s || last.pour_end_s || 140));
    const tlTotalG = Math.max(10, Number(last.target_g || totalG));
    const tScale = totalS / tlTotalS;
    const gScale = totalG / tlTotalG;
    const maxEndCap = Math.max(4, Math.round(totalS - 2));
    const out = [];
    let prevEnd = 0;
    let prevG = 0;
    for (let i = 0; i < tl.length; i++) {
      const seg = tl[i];
      const rem = tl.length - 1 - i;
      const isLast = rem === 0;
      const rawStart = Math.round((Number(seg.start_s) || 0) * tScale);
      const rawEnd = Math.round((Number(seg.pour_end_s || seg.end_s || (seg.start_s + 10))) * tScale);
      const maxStart = Math.max(prevEnd, maxEndCap - rem * 4 - 2);
      const startS = Math.max(prevEnd, Math.min(maxStart, rawStart));
      const maxEnd = Math.max(startS + 2, maxEndCap - rem * 4);
      const endS = Math.max(startS + 2, Math.min(maxEnd, rawEnd));
      const rawG = Math.round((Number(seg.target_g) || 0) * gScale);
      const maxG = Math.max(prevG + 5, totalG - rem * 5);
      const targetG = isLast ? totalG : Math.max(prevG + 5, Math.min(maxG, rawG));
      out.push({start_s: startS, end_s: endS, target_g: targetG});
      prevEnd = endS;
      prevG = targetG;
    }
    if (out.length) return out;
  }
  return _buildQuickStages(totalS, totalG, quickPourCount);
}

function _syncFinishInputsFromStages(editedIdx = -1) {
  if (!timerFinishing || timerMode !== 'live') return;
  timerStagesAutoSeeded = false;
  if (!timerStages.length) return;
  const lastStage = timerStages[timerStages.length - 1];
  const finWaterEl = $('tm-fin-water');
  if (finWaterEl) {
    const curW = _finishWaterG();
    const targetW = Math.round(Math.max(30, Math.min(2000, Number(lastStage.target_g) || curW)));
    if (editedIdx === timerStages.length - 1 || targetW > curW) {
      finWaterEl.value = String(targetW);
      timerFinishWaterDirty = true;
    }
  }
  const curDurS = _finishDurationSec();
  const maxEndS = Math.max(...timerStages.map(s => Number(s.end_s) || 0));
  if (maxEndS > curDurS) {
    const nextDurS = Math.min(900, Math.ceil(maxEndS));
    if ($('tm-fin-min')) $('tm-fin-min').value = String(Math.floor(nextDurS / 60));
    if ($('tm-fin-sec')) $('tm-fin-sec').value = String(nextDurS % 60);
    timerFinishTimeDirty = true;
  }
}

function _syncDirectLogFinishFromDrawer({resetDirty = false} = {}) {
  if (!timerFinishing || timerMode !== 'live' || timerElapsedMs > 0) return;
  if (resetDirty) {
    timerFinishWaterDirty = false;
    timerFinishTimeDirty = false;
  }
  if (!timerFinishWaterDirty && $('tm-fin-water')) {
    $('tm-fin-water').value = String(_targetTotalWater());
  }
  if (!timerFinishTimeDirty) {
    const durS = _targetDurationSec();
    if ($('tm-fin-min')) $('tm-fin-min').value = String(Math.floor(durS / 60));
    if ($('tm-fin-sec')) $('tm-fin-sec').value = String(durS % 60);
  }
  if (timerStagesAutoSeeded) {
    timerStages = _buildFinishSeedStages(_finishDurationSec(), _finishWaterG());
    if (selectedCurveIdx >= timerStages.length) selectedCurveIdx = timerStages.length - 1;
  }
  _saveTimerSession();
  _paintTimerRing();
  _renderTimerCurve();
}

function _onFinishInputsChanged() {
  if (timerFinishing && timerStagesAutoSeeded) {
    timerStages = _buildFinishSeedStages(_finishDurationSec(), _finishWaterG());
    if (selectedCurveIdx >= timerStages.length) selectedCurveIdx = timerStages.length - 1;
  }
  _saveTimerSession();
  _paintTimerRing();
  _renderTimerCurve();
}

function _buildQuickStages(durationS, finalG, pourCount) {
  const cnt = Math.max(1, Math.min(10, Number(pourCount) || 3));
  const totalS = Math.max(20, Math.min(900, Number(durationS) || 140));
  const drawdownS = Math.min(35, Math.max(12, totalS * 0.22));
  const activeS = Math.max(10, totalS - drawdownS);
  const stages = [];
  if (cnt === 1) {
    stages.push({start_s: 0, end_s: Math.round(activeS), target_g: finalG});
  } else if (cnt === 3) {
    const g1 = Math.round(finalG * 0.19);
    const g2 = Math.round(finalG * 0.58);
    const t1 = Math.round(Math.min(14, activeS * 0.14));
    const p1 = Math.round(Math.min(40, activeS * 0.36));
    const t2 = Math.round(Math.min(p1 + 26, activeS * 0.64));
    const p2 = Math.round(Math.min(t2 + 14, activeS * 0.76));
    stages.push(
      {start_s: 0, end_s: Math.max(4, t1), target_g: Math.max(15, g1)},
      {start_s: Math.max(t1 + 4, p1), end_s: Math.max(p1 + 6, t2), target_g: Math.max(g1 + 20, g2)},
      {start_s: Math.max(t2 + 4, p2), end_s: Math.max(p2 + 6, Math.round(activeS)), target_g: finalG},
    );
  } else {
    const segSpan = activeS / cnt;
    let prevG = 0;
    for (let i = 0; i < cnt; i++) {
      const s0 = Math.round(i * segSpan);
      const dur = Math.max(3, Math.round(segSpan * 0.52));
      const tg = i === cnt - 1 ? finalG : Math.max(prevG + 5, Math.round((finalG * (i + 1)) / cnt));
      stages.push({start_s: s0, end_s: Math.min(Math.round(activeS), s0 + dur), target_g: tg});
      prevG = tg;
    }
  }
  return stages;
}

function _reseedQuickStages() {
  if (Array.isArray(timerCustomTimeline) && timerCustomTimeline.length) {
    quickStages = timerCustomTimeline.map(s => ({
      start_s: Math.max(0, Math.round(Number(s.start_s) || 0)),
      end_s: Math.max(4, Math.round(Number(s.pour_end_s) || 10)),
      target_g: Math.max(10, Math.round(Number(s.target_g) || 40)),
    }));
  } else {
    quickStages = _buildQuickStages(_quickDurationSec(), _quickWaterG(), quickPourCount);
  }
  if (selectedCurveIdx >= quickStages.length) selectedCurveIdx = quickStages.length - 1;
  _renderTimerCurve();
}

function _renderTimerBeanSelect(forceBeanId = null) {
  const sel = $('tm-bean-select');
  if (!sel) return;
  const prev = sel.value;
  const ab = (beanList || []).find(b => b.active);
  const chosenId = (forceBeanId && (beanList || []).some(b => b.id === Number(forceBeanId)))
    ? Number(forceBeanId)
    : ((prev && (beanList || []).some(b => String(b.id) === prev)) ? Number(prev) : (ab ? ab.id : ''));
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
  const bleActive = typeof bleState !== 'undefined' && Boolean(bleState?.recording);
  _syncBeanDefaultsToTimer(Boolean(forceBeanId) || (!prev && !timerRunning && !timerStages.length && !bleActive));
}

function _fallbackTimerGrindHint() {
  const b = _selectedTimerBean();
  if (b && typeof _resolveBeanPreset === 'function') {
    const preset = _resolveBeanPreset(b.id, {includeCurrent: true});
    if (preset?.grind_eval) return preset.grind_eval;
  }
  const sameBrew = typeof current !== 'undefined' && current && (!b || current.bean_id === b.id);
  const liveInput = sameBrew ? String($('grind-eval')?.value || '').trim() : '';
  if (liveInput) return liveInput;
  const curGrind = sameBrew ? String(current.grind_eval || '').trim() : '';
  if (curGrind) return curGrind;
  return String(b?.recipe?.grind || '').trim();
}

function _syncTimerGrindRecallSelected(val) {
  const wrap = $('tm-grind-recall-pills');
  if (!wrap) return;
  const cur = String(val || '').trim();
  wrap.querySelectorAll('.grind-recall-pill').forEach(btn => {
    const on = Boolean(cur) && btn.dataset.grind === cur;
    btn.classList.toggle('selected', on);
    btn.setAttribute('aria-pressed', String(on));
  });
}

function _syncTimerGrindRecallUI({updateDatalist = true} = {}) {
  const wrap = $('tm-grind-recall-pills');
  if (typeof _collectGrindHistory !== 'function') {
    if (wrap) wrap.hidden = true;
    return;
  }
  const beanId = Number($('tm-bean-select')?.value || 0) || 0;
  const {pills, all} = _collectGrindHistory(beanId, {includeCurrent: true});
  if (updateDatalist) {
    const dl = $('grind-history-list');
    if (dl) {
      dl.replaceChildren();
      for (const g of all) {
        const opt = document.createElement('option');
        opt.value = g;
        dl.append(opt);
      }
    }
  }
  if (!wrap) return;
  wrap.replaceChildren();
  if (!pills.length) {
    wrap.hidden = true;
    return;
  }
  const curVal = String($('tm-grind')?.value || '').trim();
  for (const g of pills.slice(0, 3)) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'grind-recall-pill';
    btn.dataset.grind = g;
    btn.textContent = g;
    const on = Boolean(curVal) && curVal === g;
    btn.classList.toggle('selected', on);
    btn.setAttribute('aria-pressed', String(on));
    btn.addEventListener('click', () => {
      const inp = $('tm-grind');
      if (!inp) return;
      inp.value = g;
      _syncTimerGrindRecallSelected(g);
      _updateTimerParamSummary();
      _saveTimerSession();
    });
    wrap.append(btn);
  }
  wrap.hidden = false;
}

function _activeTimerGrindHint() {
  const tmGrindEl = $('tm-grind');
  if (tmGrindEl) {
    const typed = String(tmGrindEl.value || '').trim();
    return typed ? typed.slice(0, 12) : '';
  }
  const fallback = _fallbackTimerGrindHint();
  return fallback ? fallback.slice(0, 12) : '';
}

function _updateTimerParamSummary() {
  const el = $('tm-param-summary-text');
  if (!el) return;
  const b = _selectedTimerBean();
  const dose = ($('tm-dose')?.value || '').trim();
  const temp = ($('tm-temp')?.value || '').trim();
  const notes = ($('tm-notes')?.value || '').trim();
  const grind = _activeTimerGrindHint();
  const parts = [];
  if (b) parts.push((b.active ? '在喝 · ' : '') + b.name);
  else parts.push('自由记杯');
  if (dose) parts.push(`${dose}g粉`);
  if (temp) parts.push(`${temp}°C`);
  if (grind) parts.push(grind);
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
  const preset = (b && typeof _resolveBeanPreset === 'function')
    ? _resolveBeanPreset(b.id, {includeCurrent: true})
    : null;
  if ($('tm-dose') && (forceOverride || !$('tm-dose').value)) {
    const doseVal = preset?.dose_g != null ? preset.dose_g : (rec?.dose_g || null);
    $('tm-dose').value = doseVal != null ? String(doseVal) : '15';
  }
  if ($('tm-temp') && (forceOverride || !$('tm-temp').value)) {
    const tm = String(rec?.temp_c || '').match(/(\d+(?:\.\d+)?)/);
    const tempVal = preset?.temp_c != null ? String(preset.temp_c) : (tm ? tm[1] : '92');
    $('tm-temp').value = tempVal;
  }
  if ($('tm-target-water') && forceOverride) {
    $('tm-target-water').value = '';
    $('tm-target-water').placeholder = String(_targetTotalWater());
  }
  if ($('tm-grind') && (forceOverride || !$('tm-grind').value)) {
    $('tm-grind').value = _fallbackTimerGrindHint().slice(0, 40);
  }
  if ($('qk-water') && (forceOverride || !$('qk-water').value)) {
    $('qk-water').value = String(_targetTotalWater());
  }
  if (forceOverride && rec?.target_time) {
    const m = String(rec.target_time).match(/(\d+):(\d{2})/);
    if (m && $('qk-min') && $('qk-sec')) {
      $('qk-min').value = String(Number(m[1]));
      $('qk-sec').value = String(Number(m[2]));
    }
  }
  if ($('tm-stage-g') && !timerRunning && !timerStages.length) {
    $('tm-stage-g').value = String(_suggestNextStageWater());
  }
  _syncTimerGrindRecallUI();
  _updateTimerParamSummary();
  _renderTimerGuide();
  _reseedQuickStages();
  _syncDirectLogFinishFromDrawer({resetDirty: Boolean(forceOverride)});
}

function _renderTimerGuide() {
  const box = $('tm-guide-box');
  if (!box) return;
  if (Array.isArray(timerCustomTimeline) && timerCustomTimeline.length) {
    const idx = Math.min(timerStages.length, timerCustomTimeline.length - 1);
    const seg = timerCustomTimeline[idx];
    box.hidden = false;
    box.replaceChildren();
    const spanTxt = `${_fmtClock((seg.start_s || 0) * 1000)}–${_fmtClock((seg.pour_end_s || 0) * 1000)}`;
    const flowTxt = seg.flow_gps ? ` · ${seg.flow_gps}g/s` : '';
    box.append(
      element('span', 'tm-guide-tag', `已调第 ${idx + 1} 段`),
      element('span', 'tm-guide-text', `${seg.label || `第${idx + 1}段`}（${spanTxt}）注至 ${Math.round(seg.target_g)}g${flowTxt}`),
    );
    return;
  }
  const b = _selectedTimerBean();
  const steps = Array.isArray(b?.recipe?.steps) ? b.recipe.steps : [];
  if (!steps.length) {
    box.hidden = true;
    return;
  }
  const idx = Math.min(timerStages.length, steps.length - 1);
  box.hidden = false;
  box.replaceChildren();
  const recDose = Number(b?.recipe?.dose_g || 0);
  const curDose = Number($('tm-dose')?.value || 0);
  const scale = (recDose >= 5 && curDose >= 5 && Math.abs(curDose - recDose) >= 0.25) ? (curDose / recDose) : 1;
  const stepText = (scale !== 1 && typeof _scaleStepGrams === 'function') ? _scaleStepGrams(steps[idx], scale) : steps[idx];
  box.append(
    element('span', 'tm-guide-tag', `第 ${idx + 1} 段参考`),
    element('span', 'tm-guide-text', stepText),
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
      timerCustomTimeline = null;
      quickPourCount = p.count;
      selectedCurveIdx = -1;
      _renderQuickPresets();
      _reseedQuickStages();
    });
    frag.append(btn);
  }
  wrap.replaceChildren(frag);
}

function _activeCurveStages() {
  return timerMode === 'quick' ? quickStages : timerStages;
}

function _clampStageAt(list, idx, nextEndS, nextTargetG, maxDurS, maxWaterG) {
  const st = list[idx];
  if (!st) return;
  const prev = idx > 0 ? list[idx - 1] : null;
  const next = idx < list.length - 1 ? list[idx + 1] : null;
  const minEnd = prev ? prev.end_s + 4 : 4;
  const maxEnd = next ? Math.max(minEnd + 2, next.end_s - 4) : Math.max(minEnd + 2, maxDurS - 2);
  const clampedEnd = Math.round(Math.max(minEnd, Math.min(maxEnd, nextEndS)));
  const minG = prev ? prev.target_g + 5 : 10;
  const maxG = next ? Math.max(minG + 5, next.target_g - 5) : Math.max(minG + 5, maxWaterG);
  const clampedG = Math.round(Math.max(minG, Math.min(maxG, nextTargetG)));

  const oldDur = Math.max(3, st.end_s - st.start_s);
  const prevEnd = prev ? prev.end_s : 0;
  const nextStart = prev
    ? Math.max(prevEnd + 1, Math.min(clampedEnd - 3, Math.round(clampedEnd - Math.min(oldDur, Math.max(4, (clampedEnd - prevEnd) * 0.65)))))
    : 0;
  st.start_s = nextStart;
  st.end_s = clampedEnd;
  st.target_g = clampedG;
  if (next && next.start_s < st.end_s + 1) {
    next.start_s = Math.min(next.end_s - 2, st.end_s + 1);
  }
  if (timerMode === 'quick' && idx === list.length - 1 && $('qk-water')) {
    $('qk-water').value = String(clampedG);
  }
}

function _nudgeStage(idx, deltaG, deltaS) {
  const list = _activeCurveStages();
  const st = list[idx];
  if (!st) return;
  const durS = timerMode === 'quick'
    ? _quickDurationSec()
    : (timerFinishing
      ? Math.min(900, Math.max(_finishDurationSec(), st.end_s + Math.max(20, deltaS + 5)))
      : Math.max(_targetDurationSec(), st.end_s + 20));
  const maxW = timerMode === 'quick'
    ? Math.max(2000, _quickWaterG() + 120)
    : (timerFinishing
      ? 2000
      : Math.max(2000, _targetTotalWater() + 200));
  _clampStageAt(list, idx, st.end_s + deltaS, st.target_g + deltaG, durS, maxW);
  if (timerMode === 'live') {
    if (timerFinishing) _syncFinishInputsFromStages(idx);
    if ($('tm-stage-g')) $('tm-stage-g').value = String(_suggestNextStageWater());
    _saveTimerSession();
    _renderStageChips();
    _paintTimerRing();
  }
  _renderTimerCurve();
}

function _renderCurveEditorBar() {
  const host = $('tm-curve-editor');
  if (!host) return;
  host.replaceChildren();
  const list = _activeCurveStages();
  const isQuick = timerMode === 'quick';
  if (!list.length) {
    host.append(element('span', 'tm-curve-hint', isQuick ? '选节奏' : '记分段'));
    return;
  }
  const chipsRow = element('div', 'tm-curve-chips');
  list.forEach((st, idx) => {
    const b = element('button', 'tm-curve-chip' + (selectedCurveIdx === idx ? ' selected' : ''), `${idx + 1}段 ${_fmtClock(st.end_s * 1000)} · ${st.target_g}g`);
    b.type = 'button';
    b.addEventListener('click', () => {
      selectedCurveIdx = selectedCurveIdx === idx ? -1 : idx;
      _renderStageChips();
      _renderTimerCurve();
    });
    chipsRow.append(b);
  });
  host.append(chipsRow);

  if (selectedCurveIdx >= 0 && selectedCurveIdx < list.length) {
    const st = list[selectedCurveIdx];
    const bar = element('div', 'tm-stage-tweak');
    bar.append(element('span', 'tm-stage-tweak-lbl', `微调第 ${selectedCurveIdx + 1} 段`));
    const acts = element('div', 'tm-stage-tweak-acts');
    for (const [lbl, dg, ds] of [['−5s', 0, -5], ['+5s', 0, 5], ['−5g', -5, 0], ['+5g', 5, 0]]) {
      const nb = element('button', 'tm-tweak-btn', lbl);
      nb.type = 'button';
      nb.addEventListener('click', () => _nudgeStage(selectedCurveIdx, dg, ds));
      acts.append(nb);
    }
    if (!isQuick) {
      const rm = element('button', 'tm-tweak-btn danger', '删');
      rm.type = 'button';
      rm.addEventListener('click', () => {
        timerStages.splice(selectedCurveIdx, 1);
        timerStagesAutoSeeded = false;
        selectedCurveIdx = -1;
        if ($('tm-stage-g')) $('tm-stage-g').value = String(_suggestNextStageWater());
        _saveTimerSession();
        _renderStageChips();
        _renderTimerGuide();
        _paintTimerRing();
        _renderTimerCurve();
      });
      acts.append(rm);
    }
    bar.append(acts);
    host.append(bar);
  }
}

function _renderTimerCurve() {
  const svg = $('tm-curve-svg');
  const pane = $('tm-curve-pane');
  if (!svg || !pane) return;
  if (timerMode === 'ble') {
    pane.hidden = true;
    return;
  }
  pane.hidden = false;
  const isQuick = timerMode === 'quick';
  if ($('tm-curve-title')) $('tm-curve-title').textContent = (isQuick || timerFinishing) ? '可拖拽注水曲线' : '实时注水预览';

  const W = 340, H = 184, padL = 34, padR = 14, padT = 16, padB = 24;
  const plotW = W - padL - padR;
  const plotH = H - padT - padB;
  const stages = _activeCurveStages();
  const nowSec = (timerRunning ? Math.max(0, Date.now() - timerStartAt) : timerElapsedMs) / 1000;
  const recipeMarks = _getTimerRecipeMarks();
  const targetDur = _targetDurationSec();
  const targetWater = Math.max(_targetTotalWater(), recipeMarks.length ? recipeMarks[recipeMarks.length - 1] : 0);
  const finDur = timerFinishing ? _finishDurationSec() : 0;
  const finWater = timerFinishing ? _finishWaterG() : 0;

  const baseMaxDur = isQuick
    ? _quickDurationSec()
    : (timerFinishing
      ? Math.max(finDur, stages.length ? stages[stages.length - 1].end_s + 2 : 20)
      : Math.max(targetDur, nowSec + 15, stages.length ? stages[stages.length - 1].end_s + 20 : 120));
  const stageMaxG = stages.length ? stages[stages.length - 1].target_g : 0;
  const baseMaxWater = isQuick
    ? Math.max(_quickWaterG(), stageMaxG, 60) * 1.12
    : (timerFinishing
      ? Math.max(finWater, stageMaxG, 60) * 1.12
      : Math.max(targetWater, stageMaxG, 60) * 1.12);
  const maxDur = tmCurveDrag ? Math.max(baseMaxDur, tmCurveDrag.baseMaxDur || 0) : baseMaxDur;
  const maxWater = tmCurveDrag ? Math.max(baseMaxWater, tmCurveDrag.baseMaxWater || 0) : baseMaxWater;

  const sx = sec => padL + (Math.max(0, Math.min(maxDur, sec)) / maxDur) * plotW;
  const sy = g => padT + plotH - (Math.max(0, Math.min(maxWater, g)) / maxWater) * plotH;

  let html = `<defs><linearGradient id="tm-cv-g" x1="0" y1="0" x2="0" y2="1">`
    + `<stop offset="0%" stop-color="#385b43" stop-opacity="0.18"/>`
    + `<stop offset="100%" stop-color="#385b43" stop-opacity="0.01"/>`
    + `</linearGradient></defs>`;

  // Grid lines & axis ticks
  const yStep = maxWater > 450 ? 150 : (maxWater > 280 ? 100 : 60);
  for (let g = 0; g <= maxWater; g += yStep) {
    const yy = sy(g).toFixed(1);
    html += `<line x1="${padL}" y1="${yy}" x2="${W - padR}" y2="${yy}" stroke="#e7e5db" stroke-dasharray="${g === 0 ? '' : '3 3'}"/>`;
    html += `<text x="${padL - 5}" y="${(Number(yy) + 3.5).toFixed(1)}" text-anchor="end" fill="#8b8e82" font-size="9.5" font-family="Georgia,serif">${g}</text>`;
  }
  const xTicks = [0, Math.round(maxDur * 0.33), Math.round(maxDur * 0.66), Math.round(maxDur)];
  for (const s of xTicks) {
    const xx = sx(s).toFixed(1);
    html += `<text x="${xx}" y="${H - 6}" text-anchor="${s === 0 ? 'start' : (s >= maxDur - 2 ? 'end' : 'middle')}" fill="#8b8e82" font-size="9.5" font-family="Georgia,serif">${_fmtClock(s * 1000)}</text>`;
  }

  // Target ghost curve in live mode (prefer real parsed/coached timeline timestamps over synthetic spacing)
  const recipeTl = !isQuick ? _getTimerRecipeTimeline() : [];
  if (!isQuick && recipeTl.length) {
    let gd = `M${sx(0).toFixed(1)} ${sy(0).toFixed(1)}`;
    let prevG = 0;
    for (const seg of recipeTl) {
      gd += ` L${sx(seg.start_s).toFixed(1)} ${sy(prevG).toFixed(1)} L${sx(seg.pour_end_s).toFixed(1)} ${sy(seg.target_g).toFixed(1)}`;
      if (seg.hold_end_s > seg.pour_end_s) {
        gd += ` L${sx(seg.hold_end_s).toFixed(1)} ${sy(seg.target_g).toFixed(1)}`;
      }
      prevG = seg.target_g;
    }
    if (targetDur > recipeTl[recipeTl.length - 1].hold_end_s) {
      gd += ` L${sx(targetDur).toFixed(1)} ${sy(prevG).toFixed(1)}`;
    }
    html += `<path d="${gd}" fill="none" stroke="#9aa896" stroke-width="1.6" stroke-dasharray="5 4"/>`;
  } else if (!isQuick && recipeMarks.length) {
    const ghostDur = Math.max(30, targetDur * 0.78);
    const segSpan = ghostDur / recipeMarks.length;
    let gd = `M${sx(0).toFixed(1)} ${sy(0).toFixed(1)}`;
    let prevG = 0;
    recipeMarks.forEach((mg, i) => {
      const t0 = i * segSpan;
      const t1 = Math.min(ghostDur, t0 + Math.max(5, segSpan * 0.55));
      gd += ` L${sx(t0).toFixed(1)} ${sy(prevG).toFixed(1)} L${sx(t1).toFixed(1)} ${sy(mg).toFixed(1)}`;
      prevG = mg;
    });
    gd += ` L${sx(targetDur).toFixed(1)} ${sy(prevG).toFixed(1)}`;
    html += `<path d="${gd}" fill="none" stroke="#9aa896" stroke-width="1.6" stroke-dasharray="5 4"/>`;
  }

  // Build actual editable curve path from stages
  if (stages.length) {
    let d = `M${sx(0).toFixed(1)} ${sy(0).toFixed(1)}`;
    let prevG = 0;
    for (const st of stages) {
      d += ` L${sx(st.start_s).toFixed(1)} ${sy(prevG).toFixed(1)} L${sx(st.end_s).toFixed(1)} ${sy(st.target_g).toFixed(1)}`;
      prevG = st.target_g;
    }
    const tailEnd = isQuick
      ? maxDur
      : (timerFinishing
        ? Math.max(finDur, stages[stages.length - 1].end_s)
        : Math.max(nowSec, stages[stages.length - 1].end_s));
    const tailD = d + ` L${sx(tailEnd).toFixed(1)} ${sy(prevG).toFixed(1)}`;
    const areaD = tailD + ` L${sx(tailEnd).toFixed(1)} ${sy(0).toFixed(1)} L${sx(0).toFixed(1)} ${sy(0).toFixed(1)} Z`;
    html += `<path d="${areaD}" fill="url(#tm-cv-g)"/>`;
    html += `<path d="${d}" fill="none" stroke="#385b43" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"/>`;
    if (tailEnd > stages[stages.length - 1].end_s + 1) {
      html += `<line x1="${sx(stages[stages.length - 1].end_s).toFixed(1)}" y1="${sy(prevG).toFixed(1)}" x2="${sx(tailEnd).toFixed(1)}" y2="${sy(prevG).toFixed(1)}" stroke="#385b43" stroke-width="1.8" stroke-dasharray="4 3"/>`;
    }

    // Draggable stage handles
    stages.forEach((st, idx) => {
      const cx = sx(st.end_s).toFixed(1);
      const cy = sy(st.target_g).toFixed(1);
      const isSel = selectedCurveIdx === idx || (tmCurveDrag && tmCurveDrag.idx === idx);
      const lblY = Math.max(12, Number(cy) - (isSel ? 13 : 10)).toFixed(1);
      html += `<g class="tm-cv-handle${isSel ? ' active' : ''}" data-idx="${idx}">`;
      if (isSel) html += `<circle cx="${cx}" cy="${cy}" r="10.5" fill="#385b43" opacity="0.16"/>`;
      html += `<circle cx="${cx}" cy="${cy}" r="${isSel ? 6.2 : 5}" fill="${isSel ? '#385b43' : '#fffef9'}" stroke="#385b43" stroke-width="2.2"/>`;
      html += `<circle cx="${cx}" cy="${cy}" r="15" fill="transparent"/>`;
      if (stages.length <= 5 || isSel || idx === 0 || idx === stages.length - 1) {
        html += `<text x="${cx}" y="${lblY}" text-anchor="middle" fill="${isSel ? '#292e25' : '#385b43'}" font-size="9.8" font-family="Georgia,serif" font-weight="600">${st.target_g}g</text>`;
      }
      html += `</g>`;
    });
  }

  // Live clock vertical cursor
  if (!isQuick && !timerFinishing && (timerRunning || nowSec > 0)) {
    const lx = sx(nowSec).toFixed(1);
    const curG = stages.length ? stages[stages.length - 1].target_g : 0;
    html += `<line x1="${lx}" y1="${padT}" x2="${lx}" y2="${padT + plotH}" stroke="#c27d38" stroke-width="1.3" stroke-dasharray="3 3"/>`;
    html += `<circle cx="${lx}" cy="${sy(curG).toFixed(1)}" r="4.2" fill="#c27d38"/>`;
  }

  svg.innerHTML = html;
  svg._bounds = {W, H, padL, padR, padT, padB, plotW, plotH, maxDur, maxWater};

  const meta = $('tm-curve-meta');
  if (meta) {
    const activeIdx = (tmCurveDrag && tmCurveDrag.idx >= 0) ? tmCurveDrag.idx : selectedCurveIdx;
    if (activeIdx >= 0 && stages[activeIdx]) {
      const st = stages[activeIdx];
      const prevG = activeIdx > 0 ? stages[activeIdx - 1].target_g : 0;
      const rate = ((st.target_g - prevG) / Math.max(1, st.end_s - st.start_s)).toFixed(1);
      meta.textContent = `${activeIdx + 1}段 · ${_fmtClock(st.end_s * 1000)} · ${st.target_g}g · ${rate}g/s`;
    } else if (isQuick) {
      meta.textContent = `拖拽圆点可调 · ${_quickWaterG()}g / ${_fmtClock(_quickDurationSec() * 1000)}`;
    } else if (timerFinishing) {
      meta.textContent = `拖拽圆点可调 · ${finWater}g / ${_fmtClock(finDur * 1000)}`;
    } else {
      meta.textContent = `虚线参考 ${targetWater}g · ${_fmtClock(targetDur * 1000)}`;
    }
  }
  _renderCurveEditorBar();
}

function _initCurvePointerEvents() {
  const svg = $('tm-curve-svg');
  if (!svg || svg._bound) return;
  svg._bound = true;

  const clientToData = (ev) => {
    const rect = svg.getBoundingClientRect();
    const b = svg._bounds;
    if (!rect.width || !rect.height || !b) return null;
    const vx = ((ev.clientX - rect.left) / rect.width) * b.W;
    const vy = ((ev.clientY - rect.top) / rect.height) * b.H;
    const sec = ((vx - b.padL) / b.plotW) * b.maxDur;
    const g = ((b.padT + b.plotH - vy) / b.plotH) * b.maxWater;
    return {sec, g, maxDur: b.maxDur, maxWater: b.maxWater};
  };

  svg.addEventListener('pointerdown', ev => {
    const grp = ev.target.closest?.('.tm-cv-handle');
    if (!grp) return;
    const idx = Number(grp.dataset.idx);
    const list = _activeCurveStages();
    if (!Number.isInteger(idx) || !list[idx]) return;
    ev.preventDefault();
    selectedCurveIdx = idx;
    tmCurveDrag = {
      idx,
      pointerId: ev.pointerId,
      baseMaxDur: svg._bounds?.maxDur || 0,
      baseMaxWater: svg._bounds?.maxWater || 0,
    };
    svg.setPointerCapture?.(ev.pointerId);
    svg.classList.add('dragging');
    _renderTimerCurve();
  });

  svg.addEventListener('pointermove', ev => {
    if (!tmCurveDrag || tmCurveDrag.pointerId !== ev.pointerId) return;
    const pt = clientToData(ev);
    if (!pt) return;
    const list = _activeCurveStages();
    const dragMaxDur = (timerMode === 'live' && timerFinishing) ? 900 : pt.maxDur;
    const dragMaxWater = (timerMode === 'live' && timerFinishing) ? 2000 : Math.min(2000, Math.round(pt.maxWater));
    _clampStageAt(list, tmCurveDrag.idx, pt.sec, pt.g, dragMaxDur, dragMaxWater);
    if (timerMode === 'live') {
      if (timerFinishing) _syncFinishInputsFromStages(tmCurveDrag.idx);
      _renderStageChips();
      _paintTimerRing();
    }
    _renderTimerCurve();
  });

  const endDrag = ev => {
    if (!tmCurveDrag || (ev && tmCurveDrag.pointerId !== ev.pointerId)) return;
    svg.releasePointerCapture?.(tmCurveDrag.pointerId);
    tmCurveDrag = null;
    svg.classList.remove('dragging');
    if (timerMode === 'live') _saveTimerSession();
    _renderTimerCurve();
  };
  svg.addEventListener('pointerup', endDrag);
  svg.addEventListener('pointercancel', endDrag);
}

function _renderStageChips() {
  const list = $('tm-stage-list');
  if (!list) return;
  list.replaceChildren();
  const marks = _getTimerRecipeMarks();
  const total = Math.max(_targetTotalWater(), marks.length ? marks[marks.length - 1] : 0);
  const nextSuggest = _suggestNextStageWater();
  if ($('tm-stage-suggest')) $('tm-stage-suggest').textContent = `建议 ${nextSuggest}g`;
  if (!timerStages.length || timerFinishing) {
    list.hidden = true;
    return;
  }
  list.hidden = false;
  const frag = document.createDocumentFragment();
  timerStages.forEach((st, idx) => {
    const chip = element('div', 'tm-stage-chip' + (timerMode === 'live' && selectedCurveIdx === idx ? ' selected' : ''));
    const body = element('button', 'tm-stage-chip-btn');
    body.type = 'button';
    body.setAttribute('aria-label', `微调第${idx + 1}段`);
    body.append(
      element('strong', '', `${idx + 1}段`),
      element('span', '', `${_fmtClock(st.end_s * 1000)} ·`),
      element('em', '', `${st.target_g}g`),
    );
    body.addEventListener('click', () => {
      selectedCurveIdx = selectedCurveIdx === idx ? -1 : idx;
      if (window.innerWidth < 760) _setMobileLiveCurve(selectedCurveIdx >= 0);
      _renderStageChips();
      _renderTimerCurve();
    });
    const del = element('button', 'tm-stage-rm', '×');
    del.type = 'button';
    del.setAttribute('aria-label', `移除第${idx + 1}段`);
    del.addEventListener('click', () => {
      timerStages.splice(idx, 1);
      if (selectedCurveIdx === idx) {
        selectedCurveIdx = -1;
        if (window.innerWidth < 760) _setMobileLiveCurve(false);
      } else if (selectedCurveIdx > idx) {
        selectedCurveIdx -= 1;
      }
      if ($('tm-stage-g')) $('tm-stage-g').value = String(_suggestNextStageWater());
      _saveTimerSession();
      _renderStageChips();
      _renderTimerGuide();
      _paintTimerRing();
      _renderTimerCurve();
    });
    chip.append(body, del);
    frag.append(chip);
  });
  if (timerStages[timerStages.length - 1].target_g < total) {
    frag.append(element('span', 'tm-stage-hint-pill', `下段参考 ${nextSuggest}g`));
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
  const displayG = timerFinishing ? Number($('tm-fin-water')?.value || _targetTotalWater()) : (lastG > 0 ? lastG : _targetTotalWater());
  if ($('tm-water-now')) {
    $('tm-water-now').textContent = lastG > 0 || timerFinishing ? `${displayG} g` : `目标 ${displayG} g`;
  }
  if ($('tm-phase-label')) {
    if (timerFinishing) $('tm-phase-label').textContent = '核对后保存';
    else if (!timerRunning && nowMs === 0) $('tm-phase-label').textContent = `参考 ${_fmtClock(targetS * 1000)}`;
    else if (timerRunning) $('tm-phase-label').textContent = timerStages.length === 0 ? '冲完点收杯' : `已记 ${timerStages.length} 段`;
    else $('tm-phase-label').textContent = '已暂停';
  }
  const addBtn = $('tm-stage-btn');
  if (addBtn) {
    addBtn.textContent = timerStages.length ? `记分段(${timerStages.length})` : '记分段';
  }
}

function _tickTimer() {
  if (!timerRunning) return;
  _paintTimerRing();
  const now = performance.now();
  if (now - lastCurvePaintMs >= 450 && !tmCurveDrag) {
    lastCurvePaintMs = now;
    _renderTimerCurve();
  }
  timerRaf = requestAnimationFrame(_tickTimer);
}

function _syncTimerControls() {
  const started = timerRunning || timerElapsedMs > 0;
  if ($('tm-ring-card')) $('tm-ring-card').hidden = timerFinishing;
  if ($('tm-finish-card')) $('tm-finish-card').hidden = !timerFinishing;
  if ($('tm-stage-ctrl')) $('tm-stage-ctrl').hidden = true;
  if ($('tm-start-btn')) {
    $('tm-start-btn').hidden = timerRunning || timerFinishing;
    $('tm-start-btn').textContent = timerElapsedMs > 0 ? '继续计时' : '开始计时';
  }
  if ($('tm-direct-log-btn')) $('tm-direct-log-btn').hidden = started || timerFinishing;
  if ($('tm-pause-btn')) $('tm-pause-btn').hidden = !timerRunning || timerFinishing;
  if ($('tm-stage-btn')) $('tm-stage-btn').hidden = !timerRunning || timerFinishing;
  if ($('tm-finish-btn')) $('tm-finish-btn').hidden = !started || timerFinishing;
  if ($('tm-save-btn')) $('tm-save-btn').hidden = !timerFinishing;
  if ($('tm-resume-btn')) {
    $('tm-resume-btn').hidden = !timerFinishing;
    $('tm-resume-btn').textContent = timerElapsedMs > 0 ? '继续计时' : '开始计时';
  }
  if ($('tm-reset-btn')) $('tm-reset-btn').hidden = !started && !timerFinishing;
}

function _setMobileLiveCurve(open) {
  mobileLiveCurveOpen = Boolean(open);
  const pane = $('tm-curve-pane');
  const btn = $('tm-curve-toggle');
  if (pane) pane.classList.toggle('mobile-live-open', mobileLiveCurveOpen);
  if (btn) {
    btn.classList.toggle('active', mobileLiveCurveOpen);
    btn.setAttribute('aria-expanded', String(mobileLiveCurveOpen));
  }
  if (mobileLiveCurveOpen && timerMode === 'live') _renderTimerCurve();
}

function _resetTimerState() {
  timerRunning = false;
  timerFinishing = false;
  timerStartAt = 0;
  timerElapsedMs = 0;
  timerStages = [];
  timerStagesAutoSeeded = false;
  timerFinishWaterDirty = false;
  timerFinishTimeDirty = false;
  selectedCurveIdx = -1;
  _setMobileLiveCurve(false);
  cancelAnimationFrame(timerRaf);
  _releaseTimerWakeLock();
  _saveTimerSession();
  if ($('tm-stage-g')) $('tm-stage-g').value = String(_suggestNextStageWater());
  if ($('tm-notes')) $('tm-notes').value = '';
  _updateTimerParamSummary();
  _syncTimerControls();
  _renderStageChips();
  _renderTimerGuide();
  _paintTimerRing();
  _renderTimerCurve();
}

function setTimerMode(nextMode) {
  timerMode = nextMode === 'ble' ? 'ble' : 'live';
  selectedCurveIdx = -1;
  _setMobileLiveCurve(false);
  for (const [id, key] of [['tm-tab-live', 'live'], ['tm-tab-ble', 'ble']]) {
    const el = $(id);
    if (el) {
      el.classList.toggle('selected', timerMode === key);
      el.setAttribute('aria-pressed', String(timerMode === key));
    }
  }
  if ($('tm-live-panel')) $('tm-live-panel').hidden = timerMode !== 'live';
  if ($('tm-ble-panel')) $('tm-ble-panel').hidden = timerMode !== 'ble';
  if ($('tm-split-shell')) $('tm-split-shell').hidden = timerMode === 'ble';
  if ($('tm-sticky-footer')) $('tm-sticky-footer').hidden = timerMode !== 'live';
  const sheet = document.querySelector('.timer-sheet');
  if (sheet) {
    sheet.classList.add('has-curve');
    sheet.dataset.mode = timerMode;
  }
  if (timerMode === 'live') {
    _renderTimerCurve();
  } else if (timerMode === 'ble' && typeof renderBleUI === 'function') {
    renderBleUI();
  }
}

function openBrewTimerSheet(initialMode = 'live', preset = null) {
  const bd = $('timer-sheet-backdrop');
  if (!bd) return;
  if (typeof isCurrentSpaceReadOnly === 'function' && isCurrentSpaceReadOnly()) {
    toast('请先解锁吧主权限');
    if (typeof openSpaceManageSheet === 'function') openSpaceManageSheet();
    return;
  }
  timerCustomTimeline = (Array.isArray(preset?.customTimeline) && preset.customTimeline.length)
    ? preset.customTimeline.map(s => ({...s}))
    : null;
  timerPresetDurationS = (Number(preset?.durationS) >= 15) ? Math.round(Number(preset.durationS)) : null;
  _renderTimerBeanSelect(preset?.beanId || null);
  if (preset) {
    if (preset.doseG && $('tm-dose')) $('tm-dose').value = String(preset.doseG);
    if (preset.tempC && $('tm-temp')) $('tm-temp').value = String(preset.tempC);
    if (preset.grindEval != null && String(preset.grindEval).trim() && $('tm-grind')) {
      $('tm-grind').value = String(preset.grindEval).trim().slice(0, 40);
    }
    if ($('tm-target-water')) {
      $('tm-target-water').value = preset.waterG ? String(Math.round(preset.waterG)) : '';
      $('tm-target-water').placeholder = String(_targetTotalWater());
    }
    if (preset.waterG && $('qk-water')) $('qk-water').value = String(Math.round(preset.waterG));
    else if ($('qk-water')) $('qk-water').value = String(_targetTotalWater());
    const targetDurS = timerPresetDurationS
      || (timerCustomTimeline?.length
        ? Math.round(Number(timerCustomTimeline[timerCustomTimeline.length - 1].hold_end_s || timerCustomTimeline[timerCustomTimeline.length - 1].pour_end_s || 140))
        : null);
    if (targetDurS) {
      if ($('qk-min')) $('qk-min').value = String(Math.floor(targetDurS / 60));
      if ($('qk-sec')) $('qk-sec').value = String(targetDurS % 60);
    }
    _updateTimerParamSummary();
    _renderTimerGuide();
  } else if (!timerRunning && timerElapsedMs === 0 && !timerFinishing && $('tm-target-water')) {
    $('tm-target-water').value = '';
    $('tm-target-water').placeholder = String(_targetTotalWater());
  }
  _renderQuickPresets();
  _setTimerParamDrawer(false);
  _setMobileLiveCurve(false);
  _reseedQuickStages();
  _syncQuickBeanInputVisibility();
  setTimerMode(initialMode);
  if (!timerRunning && timerElapsedMs === 0 && !timerFinishing) {
    const restored = _restoreTimerSession(Boolean(preset));
    if (!restored) _resetTimerState();
    else {
      _syncTimerControls();
      _renderStageChips();
      _paintTimerRing();
      _renderTimerCurve();
      if (timerRunning) _tickTimer();
    }
  } else {
    _syncTimerControls();
    _renderStageChips();
    _paintTimerRing();
    _renderTimerCurve();
  }
  _syncTimerGrindRecallUI();
  bd.hidden = false;
  bd.setAttribute('aria-hidden', 'false');
  if (typeof trackUxEvent === 'function') trackUxEvent('timer_open', String(initialMode || 'live'));
  if (typeof updateBleDockBar === 'function') updateBleDockBar();
}

function closeBrewTimerSheet(force = false) {
  const bd = $('timer-sheet-backdrop');
  if (!bd || bd.hidden) return;
  if (timerRunning && !force && !confirm('正在计时中，确定先关闭并重置本次计时？')) return;
  if (!force && typeof trackUxEvent === 'function') {
    const state = timerFinishing ? 'finishing' : (timerRunning ? 'running' : (timerElapsedMs > 0 ? 'paused' : 'idle'));
    trackUxEvent('timer_abandon', `${timerMode}:${state}`);
  }
  if (timerRunning || force) _resetTimerState();
  else {
    _setMobileLiveCurve(false);
    _releaseTimerWakeLock();
  }
  bd.querySelector('.sheet')?.classList.remove('sheet-expanded');
  bd.hidden = true;
  bd.setAttribute('aria-hidden', 'true');
  if (typeof syncGrindRecallUI === 'function') syncGrindRecallUI();
  if (typeof updateBleDockBar === 'function') updateBleDockBar();
}

function _validateBrewParams({durationS, finalG, doseG, tempC} = {}) {
  if (durationS != null && (!Number.isFinite(durationS) || durationS < 15 || durationS > 900)) {
    return {ok: false, error: '冲煮时长需在 15 秒到 15 分钟之间', field: 'qk-min'};
  }
  if (finalG != null && (!Number.isFinite(finalG) || finalG < 30 || finalG > 2000)) {
    return {ok: false, error: '总注水量需在 30g 到 2000g 之间', field: 'qk-water'};
  }
  if (doseG != null && (!Number.isFinite(doseG) || doseG < 1 || doseG > 200)) {
    return {ok: false, error: '粉量需在 1g 到 200g 之间', field: 'tm-dose'};
  }
  if (tempC != null && (!Number.isFinite(tempC) || tempC < 50 || tempC > 100)) {
    return {ok: false, error: '水温需在 50°C 到 100°C 之间', field: 'tm-temp'};
  }
  return {ok: true};
}

function _handleBrewParamInvalid(check) {
  if (!check || check.ok) return false;
  if (check.field === 'tm-dose' || check.field === 'tm-temp') {
    _setTimerParamDrawer(true);
  }
  toast(check.error);
  const el = check.field ? $(check.field) : null;
  if (el && typeof el.focus === 'function') setTimeout(() => el.focus(), 40);
  return true;
}

async function _submitManualBrew(payload, btn) {
  if (timerSubmitting) return false;
  timerSubmitting = true;
  if (btn) btn.disabled = true;
  beginMutation();
  let resumeDelay;
  let saved = false;
  try {
    const raw = await api('/api/brews/manual', payload);
    saved = true;
    if (typeof trackUxEvent === 'function') trackUxEvent('brew_save', String(payload?.source || timerMode || 'manual'));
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
    _syncTimerGrindRecallUI({updateDatalist: false});
    renderList();
    if (payload.bean_id) lastVersions.beans = '';
    persistCurrentSnapshot();
    toast(detailIsPending(norm) ? '已记入这杯，Leon 正在复盘曲线...' : '已记入这杯手冲');
    return true;
  } catch (err) {
    toast(err.message || '保存失败，请检查参数后重试');
    return false;
  } finally {
    timerSubmitting = false;
    if (btn) btn.disabled = false;
    endMutation(resumeDelay);
    if (saved && lastVersions.beans === '') syncState({wait: 0});
  }
}

function _startOrResumeTimer() {
  if (timerStagesAutoSeeded) {
    timerStages = [];
    timerStagesAutoSeeded = false;
    selectedCurveIdx = -1;
    if ($('tm-stage-g')) $('tm-stage-g').value = String(_suggestNextStageWater());
    _renderStageChips();
    _renderTimerGuide();
  }
  timerFinishing = false;
  timerFinishWaterDirty = false;
  timerFinishTimeDirty = false;
  _setMobileLiveCurve(false);
  timerStartAt = Date.now() - timerElapsedMs;
  timerRunning = true;
  _acquireTimerWakeLock();
  _saveTimerSession();
  _syncTimerControls();
  _paintTimerRing();
  _renderTimerCurve();
  _tickTimer();
}

function _pauseTimer() {
  if (!timerRunning) return;
  timerElapsedMs = Math.max(0, Date.now() - timerStartAt);
  timerRunning = false;
  cancelAnimationFrame(timerRaf);
  _releaseTimerWakeLock();
  _saveTimerSession();
  _syncTimerControls();
  _paintTimerRing();
}

function _recordTimerStage() {
  timerStagesAutoSeeded = false;
  const nowS = Math.max(3, Math.round((timerRunning ? (Date.now() - timerStartAt) : timerElapsedMs) / 100) / 10);
  const gVal = _suggestNextStageWater();
  const prev = timerStages[timerStages.length - 1];
  const nextG = prev && gVal <= prev.target_g ? prev.target_g + 20 : gVal;
  const startS = prev ? Math.min(nowS - 2, Math.max(prev.end_s + 2, prev.end_s + (nowS - prev.end_s) * 0.35)) : 0;
  timerStages.push({
    start_s: Math.max(0, Math.round(startS * 10) / 10),
    end_s: Math.max(startS + 2, nowS),
    target_g: Math.round(nextG * 10) / 10,
  });
  if ($('tm-stage-g')) $('tm-stage-g').value = String(_suggestNextStageWater());
  _saveTimerSession();
  _renderStageChips();
  _renderTimerGuide();
  _paintTimerRing();
  _renderTimerCurve();
  toast(`已记第 ${timerStages.length} 段 · ${nextG}g`);
}

function _enterFinishConfirm() {
  const elapsedMs = timerRunning ? Math.max(0, Date.now() - timerStartAt) : timerElapsedMs;
  timerRunning = false;
  timerElapsedMs = elapsedMs;
  timerFinishing = true;
  timerFinishWaterDirty = false;
  timerFinishTimeDirty = false;
  cancelAnimationFrame(timerRaf);
  _releaseTimerWakeLock();

  _populateFinishInputs(elapsedMs);
  if (!timerStages.length) {
    timerStages = _buildFinishSeedStages(_finishDurationSec(), _finishWaterG());
    timerStagesAutoSeeded = true;
  }
  _saveTimerSession();
  _syncTimerControls();
  _renderStageChips();
  _paintTimerRing();
  _renderTimerCurve();
}

function _reconcileFinishStages(rawStages, durS, finalG) {
  if (!Array.isArray(rawStages) || !rawStages.length) return [];
  const valid = rawStages.filter(s => s && Number.isFinite(Number(s.target_g)) && Number(s.target_g) > 0);
  if (!valid.length) return [];
  const maxRawEnd = Math.max(...valid.map(s => Math.max(2, Number(s.end_s) || 2)));
  const maxRawG = Math.max(...valid.map(s => Number(s.target_g) || 0));
  const tScale = maxRawEnd > durS ? (durS / maxRawEnd) : 1;
  const gScale = maxRawG > finalG ? (finalG / maxRawG) : 1;
  const out = [];
  let prevEnd = 0;
  let prevG = 0;
  const n = valid.length;
  for (let i = 0; i < n; i++) {
    const s = valid[i];
    const rem = n - 1 - i;
    const scaledStart = Math.max(0, (Number(s.start_s) || 0) * tScale);
    const scaledEnd = Math.max(2, (Number(s.end_s) || 2) * tScale);
    const endCap = Math.max(prevEnd + 2, durS - rem * 2);
    const startCap = Math.max(prevEnd, endCap - 2);
    const startS = Math.max(prevEnd, Math.min(startCap, scaledStart));
    const endS = Math.min(durS, Math.max(startS + 2, Math.min(endCap, scaledEnd)));
    const scaledG = (Number(s.target_g) || 0) * gScale;
    const gCap = Math.max(prevG + 1, finalG - rem);
    const targetG = Math.min(finalG, Math.max(prevG + 1, Math.min(gCap, scaledG)));
    out.push({
      start_s: Math.round(startS * 10) / 10,
      end_s: Math.round(endS * 10) / 10,
      target_g: Math.round(targetG * 10) / 10,
    });
    prevEnd = endS;
    prevG = targetG;
  }
  return out;
}

async function _finishLiveTimer() {
  const mins = Number($('tm-fin-min')?.value || 0);
  const secs = Number($('tm-fin-sec')?.value || 0);
  const durS = Math.round((mins * 60 + secs) * 10) / 10;
  const finalG = Number($('tm-fin-water')?.value || 0);
  const notes = ($('tm-notes')?.value || '').trim();
  const beanId = $('tm-bean-select')?.value ? Number($('tm-bean-select').value) : null;
  const doseG = $('tm-dose')?.value !== '' && $('tm-dose')?.value != null ? Number($('tm-dose').value) : null;
  const tempC = $('tm-temp')?.value !== '' && $('tm-temp')?.value != null ? Number($('tm-temp').value) : null;
  const grindEval = ($('tm-grind')?.value || '').trim().slice(0, 40);
  const check = _validateBrewParams({durationS: durS, finalG, doseG, tempC});
  if (!check.ok) {
    if (check.field === 'qk-min') check.field = 'tm-fin-min';
    if (check.field === 'qk-water') check.field = 'tm-fin-water';
    _handleBrewParamInvalid(check);
    return;
  }
  const stagesToSend = _reconcileFinishStages(timerStages, durS, finalG);
  await _submitManualBrew({
    source: timerElapsedMs > 0 ? 'web_timer' : 'manual',
    duration_s: durS,
    final_g: finalG,
    dose_g: doseG,
    temp_c: tempC,
    grind_eval: grindEval,
    bean_id: beanId,
    stages: stagesToSend,
    notes,
  }, $('tm-save-btn'));
}

function _syncQuickBeanInputVisibility() {
  const wrap = $('qk-bean-wrap');
  if (!wrap) return;
  wrap.hidden = Boolean($('tm-bean-select')?.value);
}

async function _submitQuickForm(e) {
  e.preventDefault();
  const mins = Number($('qk-min')?.value || 0);
  const secs = Number($('qk-sec')?.value || 0);
  const durS = Math.round((mins * 60 + secs) * 10) / 10;
  const finalG = Number($('qk-water')?.value || 0);
  const beanId = $('tm-bean-select')?.value ? Number($('tm-bean-select').value) : null;
  const customBean = !beanId ? ($('qk-bean-name')?.value || '').trim() : '';
  const doseG = $('tm-dose')?.value !== '' && $('tm-dose')?.value != null ? Number($('tm-dose').value) : null;
  const tempC = $('tm-temp')?.value !== '' && $('tm-temp')?.value != null ? Number($('tm-temp').value) : null;
  const grindEval = ($('tm-grind')?.value || '').trim().slice(0, 40);
  if (_handleBrewParamInvalid(_validateBrewParams({durationS: durS, finalG, doseG, tempC}))) return;
  const notes = ($('qk-notes')?.value || '').trim();
  const stagesPayload = quickStages.length ? quickStages.map(s => ({
    start_s: s.start_s,
    end_s: s.end_s,
    target_g: s.target_g,
  })) : undefined;
  const ok = await _submitManualBrew({
    source: 'manual',
    duration_s: durS,
    final_g: finalG,
    dose_g: doseG,
    temp_c: tempC,
    grind_eval: grindEval,
    bean_id: beanId,
    bean: customBean || undefined,
    pour_count: quickPourCount,
    stages: stagesPayload,
    notes,
  }, $('qk-submit-btn'));
  if (ok && $('qk-bean-name')) $('qk-bean-name').value = '';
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
  $('tm-curve-toggle')?.addEventListener('click', () => _setMobileLiveCurve(!mobileLiveCurveOpen));
  $('tm-bean-select')?.addEventListener('change', () => {
    timerCustomTimeline = null;
    _syncBeanDefaultsToTimer(true);
    _syncQuickBeanInputVisibility();
    _saveTimerSession();
  });
  $('tm-dose')?.addEventListener('input', () => {
    if ($('tm-target-water')) $('tm-target-water').placeholder = String(_targetTotalWater());
    if (!timerRunning && !timerStages.length && $('tm-stage-g')) {
      $('tm-stage-g').value = String(_suggestNextStageWater());
    }
    _updateTimerParamSummary();
    _renderStageChips();
    _renderTimerGuide();
    _syncDirectLogFinishFromDrawer();
    _saveTimerSession();
    _paintTimerRing();
    _reseedQuickStages();
  });
  $('tm-temp')?.addEventListener('input', _updateTimerParamSummary);
  $('tm-target-water')?.addEventListener('input', () => {
    _updateTimerParamSummary();
    _syncDirectLogFinishFromDrawer();
    _saveTimerSession();
    _paintTimerRing();
    _renderTimerCurve();
  });
  $('tm-grind')?.addEventListener('input', () => {
    _syncTimerGrindRecallSelected($('tm-grind')?.value || '');
    _updateTimerParamSummary();
    _saveTimerSession();
  });
  $('tm-notes')?.addEventListener('input', _updateTimerParamSummary);
  $('tm-stage-g')?.addEventListener('input', () => _paintTimerRing());
  $('tm-fin-water')?.addEventListener('input', () => { timerFinishWaterDirty = true; _onFinishInputsChanged(); });
  $('tm-fin-min')?.addEventListener('input', () => { timerFinishTimeDirty = true; _onFinishInputsChanged(); });
  $('tm-fin-sec')?.addEventListener('input', () => { timerFinishTimeDirty = true; _onFinishInputsChanged(); });
  document.querySelectorAll('.tm-fin-step').forEach(btn => {
    btn.addEventListener('click', () => {
      const inp = $('tm-fin-water');
      if (!inp) return;
      const delta = Number(btn.dataset.delta || 0);
      const next = Math.max(30, Math.min(2000, Math.round(Number(inp.value || _targetTotalWater()) + delta)));
      inp.value = String(next);
      timerFinishWaterDirty = true;
      _onFinishInputsChanged();
    });
  });
  for (const qid of ['qk-water', 'qk-min', 'qk-sec']) {
    $(qid)?.addEventListener('input', _reseedQuickStages);
  }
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
  $('tm-start-btn')?.addEventListener('click', _startOrResumeTimer);
  $('tm-direct-log-btn')?.addEventListener('click', _enterFinishConfirm);
  $('tm-pause-btn')?.addEventListener('click', _pauseTimer);
  $('tm-ring-hit')?.addEventListener('click', () => {
    if (timerFinishing) return;
    if (timerRunning) _pauseTimer();
    else if (timerElapsedMs > 0) _startOrResumeTimer();
  });
  $('tm-stage-btn')?.addEventListener('click', _recordTimerStage);
  $('tm-finish-btn')?.addEventListener('click', _enterFinishConfirm);
  $('tm-save-btn')?.addEventListener('click', _finishLiveTimer);
  $('tm-resume-btn')?.addEventListener('click', _startOrResumeTimer);
  $('tm-reset-btn')?.addEventListener('click', _resetTimerState);
  $('ble-fallback-timer-btn')?.addEventListener('click', () => setTimerMode('live'));
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden && timerRunning) _acquireTimerWakeLock();
  });
  _initCurvePointerEvents();
  _initSheetDragExpand();
}

function _initSheetDragExpand() {
  document.querySelectorAll('.sheet-backdrop .sheet').forEach(sheet => {
    const backdrop = sheet.closest('.sheet-backdrop');
    if (backdrop && backdrop.dataset.resetObs !== '1') {
      backdrop.dataset.resetObs = '1';
      const obs = new MutationObserver(() => {
        if (backdrop.hidden) {
          sheet.classList.remove('sheet-expanded', 'sheet-dragging');
          sheet.style.transform = '';
        }
      });
      obs.observe(backdrop, {attributes: true, attributeFilter: ['hidden']});
    }
    const handle = sheet.querySelector('.sheet-handle');
    const head = sheet.querySelector('.sheet-head');
    const targets = [handle, head].filter(Boolean);
    if (!targets.length || sheet.dataset.dragWired === '1') return;
    sheet.dataset.dragWired = '1';

    const closeBtn = sheet.querySelector('[aria-label="关闭"]') || sheet.querySelector('.sheet-close');
    let startY = 0, lastDy = 0, dragging = false, pointerId = null;

    const onDown = ev => {
      if (ev.button !== 0 && ev.pointerType === 'mouse') return;
      if (ev.target.closest('button, a, input, select')) return;
      dragging = true;
      pointerId = ev.pointerId;
      startY = ev.clientY;
      lastDy = 0;
      sheet.classList.add('sheet-dragging');
      try { ev.currentTarget.setPointerCapture?.(ev.pointerId); } catch {}
    };
    const onMove = ev => {
      if (!dragging || ev.pointerId !== pointerId) return;
      lastDy = ev.clientY - startY;
      const expanded = sheet.classList.contains('sheet-expanded');
      if (lastDy > 0) {
        sheet.style.transform = `translateY(${Math.min(180, lastDy * 0.72)}px)`;
      } else if (!expanded) {
        sheet.style.transform = `translateY(${Math.max(-44, lastDy * 0.35)}px)`;
      }
    };
    const onEnd = ev => {
      if (!dragging || (pointerId != null && ev.pointerId !== pointerId)) return;
      dragging = false;
      pointerId = null;
      sheet.classList.remove('sheet-dragging');
      sheet.style.transform = '';
      const expanded = sheet.classList.contains('sheet-expanded');
      if (lastDy < -36 && !expanded) {
        sheet.classList.add('sheet-expanded');
        if (sheet.classList.contains('timer-sheet') && typeof _renderTimerCurve === 'function') {
          requestAnimationFrame(_renderTimerCurve);
        }
      } else if (lastDy > 44 && expanded) {
        sheet.classList.remove('sheet-expanded');
      } else if (lastDy > 90 && !expanded) {
        if (backdrop?.id === 'timer-sheet-backdrop') closeBrewTimerSheet(false);
        else closeBtn?.click();
      } else if (Math.abs(lastDy) < 8 && ev.currentTarget === handle) {
        sheet.classList.toggle('sheet-expanded');
        if (sheet.classList.contains('timer-sheet') && typeof _renderTimerCurve === 'function') {
          requestAnimationFrame(_renderTimerCurve);
        }
      }
    };

    for (const el of targets) {
      el.addEventListener('pointerdown', onDown);
      el.addEventListener('pointermove', onMove);
      el.addEventListener('pointerup', onEnd);
      el.addEventListener('pointercancel', onEnd);
    }
  });
}

if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', initBrewTimerUI, {once: true});
else queueMicrotask(initBrewTimerUI);
