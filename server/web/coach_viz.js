'use strict';
let showGhostCurve = true;
let pacerTimer = 0;
let _chartScene = null;
let _openPacerFn = null;
let _highlightVizSegFn = null;
let _heroPrimaryAction = null;
let _activePhaseKey = '';
let _activePhaseBand = null;
const _timelineCache = new WeakMap();
const _customTimelines = new Map();

function _cloneTimeline(tl) {
  return (tl || []).map(s => ({...s}));
}

function getActiveCoachingTimeline(data) {
  if (!data || typeof data !== 'object') return [];
  if (data.id && _customTimelines.has(data.id)) return _customTimelines.get(data.id);
  return getCoachingTimeline(data.ai_review);
}

function _timelineSig(tl) {
  if (!tl || !tl.length) return '';
  return tl.map(s => `${Math.round(s.start_s)}-${Math.round(s.pour_end_s)}-${Math.round(s.hold_end_s)}-${Math.round(s.target_g)}`).join('|');
}

function updateGhostEditBar() {
  const bar = $('chart-ghost-bar');
  const sum = $('chart-ghost-summary');
  if (!bar || !sum) return;
  const custom = current?.id && _customTimelines.has(current.id) ? _customTimelines.get(current.id) : null;
  if (!custom || !custom.length || !showGhostCurve) {
    bar.hidden = true;
    return;
  }
  const last = custom[custom.length - 1];
  const totalS = Math.max(0, Math.round(last.hold_end_s || last.pour_end_s || 0));
  bar.hidden = false;
  sum.textContent = `已微调下杯 · ${custom.length}段 · ${Math.round(last.target_g)}g / ${duration(totalS * 1000)}`;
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

function interpolateGhostAt(ghost, sec) {
  if (!ghost || !ghost.length) return null;
  if (sec <= ghost[0].t) return ghost[0].v;
  const last = ghost[ghost.length - 1];
  if (sec >= last.t) return last.v;
  for (let i = 1; i < ghost.length; i++) {
    if (ghost[i].t >= sec) {
      const a = ghost[i - 1], b = ghost[i];
      const span = b.t - a.t;
      if (span <= 0) return b.v;
      return a.v + (b.v - a.v) * ((sec - a.t) / span);
    }
  }
  return last.v;
}

function updateChartCursor(limitMs) {
  const sc = _chartScene;
  if (!sc || !current) return;
  const pts = sc.pts;
  let lo = 0, hi = pts.length - 1, idx = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (pts[mid].t <= limitMs) { idx = mid; lo = mid + 1; }
    else hi = mid - 1;
  }
  if (idx >= 0 && sc.clipRect && sc.curLine && sc.curDot) {
    const cx = sc.xs[idx], cy = sc.ys[idx];
    const clipW = idx === pts.length - 1 ? sc.width : Math.max(0, cx + 0.5);
    sc.clipRect.setAttribute('width', clipW.toFixed(1));
    sc.curLine.setAttribute('x1', cx.toFixed(1));
    sc.curLine.setAttribute('x2', cx.toFixed(1));
    sc.curLine.removeAttribute('display');
    sc.curDot.setAttribute('cx', cx.toFixed(1));
    sc.curDot.setAttribute('cy', cy.toFixed(1));
    sc.curDot.removeAttribute('display');
  } else if (sc.clipRect && sc.curLine && sc.curDot) {
    sc.clipRect.setAttribute('width', '0');
    sc.curLine.setAttribute('display', 'none');
    sc.curDot.setAttribute('display', 'none');
  }
  const last = idx >= 0 ? pts[idx] : null;
  const sec = Math.min(limitMs, current.duration_ms) / 1000;
  const unit = metric === 'w' ? 'g' : 'g/s';
  let txt = `${sec.toFixed(1)}s · ${last ? (last[metric] / 100).toFixed(1) : '—'}${unit}`;
  if (last && sc.ghost?.length) {
    const gv = interpolateGhostAt(sc.ghost, last.t / 1000);
    if (gv != null) {
      const diff = (last[metric] / 100) - gv;
      const sign = diff >= 0 ? '+' : '';
      const dTxt = metric === 'w' ? `${sign}${Math.round(diff)}g` : `${sign}${diff.toFixed(1)}`;
      txt += ` · 建议 ${metric === 'w' ? Math.round(gv) : gv.toFixed(1)}${unit} (${dTxt})`;
    }
  }
  $('replay-value').textContent = txt;
}

function drawChart(fast = false) {
  if (!current || !current.points) return;
  const limit = Number($('timeline').value) * 1000;
  if (fast && _chartScene && _chartScene.brewId === current.id && _chartScene.metric === metric) {
    updateChartCursor(limit);
    return;
  }
  const points = metric === 'f' ? getSmoothedFlow(current.points) : current.points.filter(p => p.w != null);
  const tl = getActiveCoachingTimeline(current);
  const cmpBtn = $('compare-chart');
  if (cmpBtn) {
    cmpBtn.hidden = !tl.length;
    cmpBtn.setAttribute('aria-pressed', String(Boolean(tl.length && showGhostCurve)));
  }
  updateGhostEditBar();
  const svg = $('chart');
  const width = Math.max(280, svg.clientWidth || _chartScene?.width || 320);
  const height = width < 420 ? 156 : 216;
  const lastPt = points.length ? points[points.length - 1] : null;
  const bandKey = _activePhaseBand ? `${_activePhaseBand.startMs}-${_activePhaseBand.endMs}` : '';
  const tlKey = _timelineSig(tl);
  const sceneKey = `${current.id}:${metric}:${showGhostCurve ? 1 : 0}:${typeof isCurrentSpaceReadOnly === 'function' && isCurrentSpaceReadOnly() ? 1 : 0}:${points.length}:${current.duration_ms}:${tlKey}:${width}:${lastPt ? lastPt.t : 0}:${lastPt ? lastPt[metric] : 0}:${bandKey}`;
  if (_chartScene && _chartScene.key === sceneKey) {
    updateChartCursor(limit);
    return;
  }

  const ghost = (tl.length && showGhostCurve) ? buildGhostSeries(tl, metric) : [];
  const left = 36, right = 12, top = 16, bottom = 28;
  svg.setAttribute('viewBox', `0 0 ${width} ${height}`);
  const allowNeg = metric === 'f' || (current.final_cg != null && current.final_cg < 0);
  let low = 0, high = 1;
  for (const p of points) {
    const v = p[metric] / 100;
    if (allowNeg && v < low) low = v;
    if (v > high) high = v;
  }
  for (const g of ghost) {
    if (allowNeg && g.v < low) low = g.v;
    if (g.v > high) high = g.v;
  }
  const padding = (high - low) * .12;
  const min = (allowNeg && low < 0) ? low - padding : 0;
  const max = high + padding;
  const ghostMaxMs = ghost.length ? ghost[ghost.length - 1].t * 1000 : 0;
  const xmax = Math.max(1000, current.duration_ms, ghostMaxMs);
  const xSpan = width - left - right, ySpan = height - top - bottom, vSpan = max - min;
  const x = t => left + xSpan * t / xmax;
  const y = v => height - bottom - ySpan * (Math.max(min, v) - min) / vSpan;

  let markup = `<defs><clipPath id="chart-clip"><rect id="chart-clip-rect" x="0" y="0" width="${width}" height="${height}"/></clipPath>`
    + `<linearGradient id="chart-area-grad" x1="0" y1="0" x2="0" y2="1"><stop offset="0%" stop-color="#385b43" stop-opacity="0.18"/><stop offset="100%" stop-color="#385b43" stop-opacity="0.01"/></linearGradient></defs>`;
  if (_activePhaseBand) {
    const bx1 = Math.max(left, Math.min(width - right, x(_activePhaseBand.startMs)));
    const bx2 = Math.max(bx1 + 6, Math.min(width - right, x(_activePhaseBand.endMs)));
    markup += `<rect x="${bx1.toFixed(1)}" y="${top}" width="${(bx2 - bx1).toFixed(1)}" height="${(height - top - bottom).toFixed(1)}" rx="5" fill="#385b43" opacity="0.09"/>`;
    markup += `<text x="${((bx1 + bx2) / 2).toFixed(1)}" y="${top + 11}" text-anchor="middle" fill="#385b43" font-size="10" font-weight="600">${_activePhaseBand.label || ''}</text>`;
  }
  for (let i = 0; i <= 4; i++) {
    const v = min + vSpan * i / 4;
    const yy = y(v);
    markup += `<line x1="${left}" y1="${yy.toFixed(1)}" x2="${width - right}" y2="${yy.toFixed(1)}" stroke="#e5e7df" stroke-dasharray="3 4"/><text x="${left - 7}" y="${(yy + 4).toFixed(1)}" text-anchor="end" fill="#777e70" font-size="11">${v.toFixed(metric === 'f' ? 1 : 0)}</text>`;
  }
  for (let i = 0; i <= 4; i++) {
    const t = xmax * i / 4;
    markup += `<text x="${x(t).toFixed(1)}" y="${height - 6}" text-anchor="middle" fill="#777e70" font-size="11">${Math.round(t / 1000)}s</text>`;
  }
  const ro = typeof isCurrentSpaceReadOnly === 'function' && isCurrentSpaceReadOnly();
  const ghostHandles = [];
  if (ghost.length) {
    let gpath = '';
    for (let i = 0; i < ghost.length; i++) {
      gpath += (i === 0 ? 'M' : 'L') + x(ghost[i].t * 1000).toFixed(2) + ' ' + y(ghost[i].v).toFixed(2) + ' ';
    }
    markup += `<path d="${gpath}" fill="none" stroke="#c27d38" stroke-width="2" stroke-dasharray="5 4" stroke-linejoin="round" opacity="0.88"/>`;
    const marks = ghost.filter(g => g.mark);
    const dense = marks.length > 5;
    let lastLblX = -999, lastLblY = -999;
    marks.forEach((g, idx) => {
      const gx = x(g.t * 1000), gy = y(g.v);
      if (!ro && metric === 'w' && g.segIdx != null) {
        ghostHandles.push({segIdx: g.segIdx, cx: gx, cy: gy});
        markup += `<circle cx="${gx.toFixed(1)}" cy="${gy.toFixed(1)}" r="${dense ? 6.2 : 7.5}" fill="#c27d38" opacity="0.16" class="ghost-node-halo" data-ghost-idx="${g.segIdx}"/>`
          + `<circle cx="${gx.toFixed(1)}" cy="${gy.toFixed(1)}" r="${dense ? 3.8 : 4.5}" fill="#fffef9" stroke="#c27d38" stroke-width="2.1" class="ghost-node-dot" data-ghost-idx="${g.segIdx}"/>`
          + `<circle cx="${gx.toFixed(1)}" cy="${gy.toFixed(1)}" r="15" fill="transparent" class="ghost-drag-hit" data-ghost-idx="${g.segIdx}"/>`;
      } else {
        markup += `<circle cx="${gx.toFixed(1)}" cy="${gy.toFixed(1)}" r="${dense ? 2.4 : 3}" fill="#c27d38" stroke="#f8f6ef" stroke-width="1.3"/>`;
      }
      const keep = !dense || idx === 0 || idx === Math.floor((marks.length - 1) / 2) || idx === marks.length - 1;
      if (keep) {
        const isFirst = idx === 0;
        const placeLeft = !isFirst && (metric === 'w' || idx === marks.length - 1 || gx > width - 68);
        const tx = placeLeft ? Math.max(left + 32, gx - 8) : Math.min(width - 34, gx + 7);
        const ty = Math.max(top + 12, gy - 10);
        const anchor = placeLeft ? 'end' : 'start';
        if (Math.abs(tx - lastLblX) >= 34 || Math.abs(ty - lastLblY) >= 16) {
          markup += `<text x="${tx.toFixed(1)}" y="${ty.toFixed(1)}" text-anchor="${anchor}" fill="#9a5c1f" stroke="#f8f6ef" stroke-width="4" paint-order="stroke" font-size="10" font-weight="600">${g.mark}</text>`;
          lastLblX = tx;
          lastLblY = ty;
        }
      }
    });
  }

  const xs = new Float32Array(points.length);
  const ys = new Float32Array(points.length);
  let path = '', previous = null, area = '';
  for (let i = 0; i < points.length; i++) {
    const p = points[i];
    const px = x(p.t), py = y(p[metric] / 100);
    xs[i] = px; ys[i] = py;
    path += ((!previous || p.gap) ? 'M' : 'L') + px.toFixed(2) + ' ' + py.toFixed(2) + ' ';
    previous = p;
  }
  if (path) {
    if (points.length >= 2) {
      const baseY = (height - bottom).toFixed(1);
      area = `${path}L${xs[points.length - 1].toFixed(1)} ${baseY} L${xs[0].toFixed(1)} ${baseY} Z`;
      markup += `<path d="${area}" clip-path="url(#chart-clip)" fill="url(#chart-area-grad)"/>`;
    }
    markup += `<path d="${path}" clip-path="url(#chart-clip)" fill="none" stroke="#385b43" stroke-width="2.4" stroke-linejoin="round" stroke-linecap="round"/>`;
    markup += `<line id="chart-cur-line" x1="${left}" y1="${top}" x2="${left}" y2="${height - bottom}" stroke="#b3bdaa" stroke-dasharray="3 4"/><circle id="chart-cur-dot" cx="${left}" cy="${height - bottom}" r="4" fill="#385b43" stroke="#fffef9" stroke-width="2"/>`;
  } else {
    markup += `<text x="${width / 2}" y="${height / 2}" text-anchor="middle" fill="#777e70" font-size="13">等待曲线数据</text>`;
  }
  svg.innerHTML = markup;
  svg.setAttribute('aria-label', `${metric === 'w' ? '重量' : '流速'}曲线，共 ${points.length} 点`);
  _chartScene = {
    key: sceneKey, brewId: current.id, metric, width, height, left, right, top, bottom, min, max, xmax,
    pts: points, xs, ys, ghost, ghostHandles,
    clipRect: $('chart-clip-rect'), curLine: $('chart-cur-line'), curDot: $('chart-cur-dot'),
  };
  updateChartCursor(limit);
}

function _applyGhostNodeDrag(clientX, clientY, idx, fixedScene) {
  const sc = fixedScene || _chartScene;
  const svg = $('chart');
  if (!sc || !svg || !current?.id) return;
  let tl = _customTimelines.get(current.id);
  if (!tl) {
    const base = getCoachingTimeline(current.ai_review);
    if (!base.length) return;
    tl = _cloneTimeline(base);
    _customTimelines.set(current.id, tl);
  }
  const seg = tl[idx];
  if (!seg) return;
  const rect = svg.getBoundingClientRect();
  if (!rect.width || !rect.height) return;
  const svgX = ((clientX - rect.left) / rect.width) * sc.width;
  const svgY = ((clientY - rect.top) / rect.height) * sc.height;
  const xSpan = Math.max(1, sc.width - sc.left - sc.right);
  const ySpan = Math.max(1, sc.height - sc.top - sc.bottom);
  const rawSec = Math.max(0, ((svgX - sc.left) / xSpan) * (sc.xmax / 1000));
  const rawG = sc.min + ((sc.height - sc.bottom - svgY) / ySpan) * (sc.max - sc.min);

  const prevG = idx > 0 ? Number(tl[idx - 1].target_g) : 0;
  const minG = Math.round(prevG + 10);
  const maxG = idx < tl.length - 1
    ? Math.max(minG + 5, Math.round(Number(tl[idx + 1].target_g) - 10))
    : Math.max(450, Math.round(prevG + 200));
  const nextG = Math.max(minG, Math.min(maxG, Math.round(rawG / 5) * 5));

  const minEndS = Math.round(Number(seg.start_s) + 4);
  const nextStartS = idx < tl.length - 1 ? Number(tl[idx + 1].start_s) : Math.max(minEndS + 30, Math.round(sc.xmax / 1000) + 20);
  const maxEndS = idx < tl.length - 1 ? Math.max(minEndS + 2, Math.round(nextStartS - 2)) : Math.min(420, nextStartS);
  const oldHold = Math.max(0, Number(seg.hold_end_s) - Number(seg.pour_end_s));
  const nextEndS = Math.max(minEndS, Math.min(maxEndS, Math.round(rawSec)));

  seg.target_g = nextG;
  seg.pour_end_s = nextEndS;
  if (idx < tl.length - 1) {
    seg.hold_end_s = Math.min(nextStartS, Math.max(nextEndS, nextEndS + Math.min(oldHold, nextStartS - nextEndS)));
  } else {
    seg.hold_end_s = Math.max(nextEndS + 10, nextEndS + oldHold);
  }
  seg.flow_gps = Number(((seg.target_g - prevG) / Math.max(1, seg.pour_end_s - seg.start_s)).toFixed(1));
  if (idx + 1 < tl.length) {
    const nx = tl[idx + 1];
    nx.flow_gps = Number(((nx.target_g - seg.target_g) / Math.max(1, nx.pour_end_s - nx.start_s)).toFixed(1));
  }

  drawChart(false);
  if ($('replay-value')) {
    $('replay-value').textContent = `调${seg.label} · ${duration(seg.pour_end_s * 1000)} → ${Math.round(seg.target_g)}g (${seg.flow_gps}g/s)`;
  }
}

function scrubChartByClientX(clientX) {
  const sc = _chartScene, svg = $('chart');
  if (!sc || !svg || !current) return;
  const rect = svg.getBoundingClientRect();
  if (!rect.width) return;
  const svgX = ((clientX - rect.left) / rect.width) * sc.width;
  const xSpan = Math.max(1, sc.width - sc.left - sc.right);
  const frac = Math.max(0, Math.min(1, (svgX - sc.left) / xSpan));
  const maxS = Number($('timeline')?.max || (current.duration_ms / 1000)) || 1;
  const targetS = Math.max(0, Math.min(maxS, (frac * sc.xmax) / 1000));
  pause();
  if ($('timeline')) $('timeline').value = String(targetS.toFixed(1));
  drawChart(true);
}

function initChartPointerScrub() {
  const svg = $('chart');
  if (!svg || svg.dataset.scrubBound === '1') return;
  svg.dataset.scrubBound = '1';
  let dragging = false;
  let dragGhostIdx = -1;
  let dragScene = null;

  const hitGhostIdx = (e) => {
    const sc = _chartScene;
    if (!sc || sc.metric !== 'w' || !showGhostCurve || !sc.ghostHandles?.length) return -1;
    const hitEl = e.target?.closest?.('[data-ghost-idx]');
    if (hitEl) return Number(hitEl.dataset.ghostIdx);
    const rect = svg.getBoundingClientRect();
    if (!rect.width || !rect.height) return -1;
    const sx = ((e.clientX - rect.left) / rect.width) * sc.width;
    const sy = ((e.clientY - rect.top) / rect.height) * sc.height;
    let best = -1, bestD = 18;
    for (const h of sc.ghostHandles) {
      const d = Math.hypot(sx - h.cx, sy - h.cy);
      if (d < bestD) { bestD = d; best = h.segIdx; }
    }
    return best;
  };

  svg.addEventListener('pointerdown', e => {
    if (!_chartScene || !_chartScene.pts?.length) return;
    const gIdx = hitGhostIdx(e);
    if (gIdx >= 0) {
      dragGhostIdx = gIdx;
      dragScene = {..._chartScene};
      pause();
      svg.classList.add('dragging-ghost');
      try { svg.setPointerCapture(e.pointerId); } catch {}
      _applyGhostNodeDrag(e.clientX, e.clientY, dragGhostIdx, dragScene);
      return;
    }
    dragging = true;
    try { svg.setPointerCapture(e.pointerId); } catch {}
    scrubChartByClientX(e.clientX);
  });
  svg.addEventListener('pointermove', e => {
    if (dragGhostIdx >= 0) {
      _applyGhostNodeDrag(e.clientX, e.clientY, dragGhostIdx, dragScene);
      return;
    }
    if (!dragging) return;
    scrubChartByClientX(e.clientX);
  });
  const endDrag = e => {
    if (dragGhostIdx >= 0) {
      dragGhostIdx = -1;
      dragScene = null;
      svg.classList.remove('dragging-ghost');
      try { svg.releasePointerCapture(e.pointerId); } catch {}
      if (current) renderReview(current);
      return;
    }
    dragging = false;
  };
  svg.addEventListener('pointerup', endDrag);
  svg.addEventListener('pointercancel', endDrag);

  $('chart-ghost-reset')?.addEventListener('click', () => {
    if (!current?.id) return;
    _customTimelines.delete(current.id);
    renderReview(current);
    drawChart(false);
    toast('已还原建议曲线');
  });
  $('chart-ghost-timer')?.addEventListener('click', () => {
    if (current) launchCoachedTimer(current);
  });
}

function launchCoachedTimer(data) {
  if (!data || typeof openBrewTimerSheet !== 'function') return false;
  const tl = getActiveCoachingTimeline(data);
  if (!tl.length) return false;
  const lastG = Math.round(Number(tl[tl.length - 1].target_g) || 0) || null;
  const mode = (typeof bleState !== 'undefined' && bleState.connected) ? 'ble' : 'live';
  openBrewTimerSheet(mode, {
    beanId: data.bean_id || null,
    doseG: data.dose_g || null,
    tempC: data.temp_c || null,
    waterG: lastG,
    customTimeline: tl,
  });
  return true;
}

function stopPacer() {
  if (pacerTimer) { clearInterval(pacerTimer); pacerTimer = 0; }
}

function pause() {
  playing = false;
  cancelAnimationFrame(animation);
  stopPacer();
  setPlayIcon(false);
  $('play').setAttribute('aria-label', '播放回放');
}

function tick(now) {
  if (!playing) return;
  const elapsed = (now - lastFrame) / 1000;
  lastFrame = now;
  const maxVal = Number($('timeline').max);
  const t = Math.min(maxVal, Number($('timeline').value) + elapsed * 4);
  $('timeline').value = t;
  drawChart(true);
  if (t >= maxVal) pause();
  else animation = requestAnimationFrame(tick);
}

function parseClockSec(str) {
  const m = String(str || '').match(/^(\d{1,2}):(\d{2})$/);
  return m ? Number(m[1]) * 60 + Number(m[2]) : null;
}

function parseStepsToTimeline(steps) {
  if (!Array.isArray(steps) || !steps.length) return [];
  const segs = [];
  let prevEnd = 0, prevG = 0;
  for (let i = 0; i < steps.length; i++) {
    const s = String(steps[i] || '');
    const times = [...s.matchAll(/(\d{1,2}:\d{2})/g)].map(m => parseClockSec(m[1])).filter(v => v != null);
    const gramsM = [...s.matchAll(/(?:累计|至|到|约)\s*(?:约\s*)?(\d+(?:\.\d+)?)\s*(?:克|g)(?![/\s]*(?:s|秒))/gi)].map(m => Number(m[1]));
    const fallbackM = s.match(/(\d+(?:\.\d+)?)\s*(?:克|g)(?![/\s]*(?:s|秒))/i);
    const fallbackG = gramsM.length ? gramsM[gramsM.length - 1] : (fallbackM ? Number(fallbackM[1]) : 0);
    const targetG = Math.max(prevG, fallbackG || 0);
    if (!targetG) continue;
    const flowM = s.match(/(?:每秒|约)\s*(\d+(?:\.\d+)?)\s*(?:克|g)|(\d+(?:\.\d+)?)\s*g\/s/i);
    let flow = flowM ? Number(flowM[1] || flowM[2]) : 4.0;
    const startS = times.length ? Math.max(prevEnd, times[0]) : prevEnd;
    let pourEndS = times.length >= 2 ? times[1] : Math.round(startS + Math.max(8, (targetG - prevG) / Math.max(1.5, flow)));
    let holdEndS = times.length >= 3 ? times[times.length - 1] : (i === steps.length - 1 ? pourEndS + 35 : pourEndS + 15);
    if (pourEndS <= startS) pourEndS = startS + Math.max(8, Math.round((targetG - prevG) / Math.max(1.5, flow)));
    if (holdEndS < pourEndS) holdEndS = pourEndS;
    if (!flowM && pourEndS > startS) flow = Number(((targetG - prevG) / (pourEndS - startS)).toFixed(1));
    const style = /闷蒸/.test(s) ? 'center_spiral' : (/中心/.test(s) ? 'center_steady' : (/小圈|绕圈/.test(s) ? 'tight_spiral' : 'gentle_pour'));
    const label = i === 0 && /闷蒸/.test(s) ? '闷蒸' : (i === 0 ? '一段' : (i === 1 ? '二段' : (i === 2 ? '三段' : `第${i + 1}段`)));
    segs.push({label, start_s: startS, pour_end_s: pourEndS, hold_end_s: holdEndS, target_g: targetG, flow_gps: flow, style});
    prevEnd = holdEndS;
    prevG = targetG;
  }
  return segs;
}

function getCoachingTimeline(review) {
  if (!review || typeof review !== 'object') return [];
  if (_timelineCache.has(review)) return _timelineCache.get(review);
  const nr = review.next_recipe;
  let out = [];
  if (nr) {
    if (Array.isArray(nr.timeline) && nr.timeline.length >= 1) {
      out = nr.timeline.filter(x => x && Number(x.target_g) > 0);
    } else {
      out = parseStepsToTimeline(nr.steps);
    }
  }
  _timelineCache.set(review, out);
  return out;
}

function buildGhostSeries(tl, metricMode) {
  if (!tl.length) return [];
  const pts = [];
  let prevG = 0;
  if (metricMode === 'w') {
    pts.push({t: 0, v: 0});
    tl.forEach((s, idx) => {
      if (s.start_s > pts[pts.length - 1].t) pts.push({t: s.start_s, v: prevG});
      pts.push({t: s.pour_end_s, v: s.target_g, mark: `${Math.round(s.target_g)}g`, segIdx: idx});
      if (s.hold_end_s > s.pour_end_s) pts.push({t: s.hold_end_s, v: s.target_g});
      prevG = s.target_g;
    });
  } else {
    pts.push({t: 0, v: 0});
    for (const s of tl) {
      const rate = s.flow_gps || Number(((s.target_g - prevG) / Math.max(1, s.pour_end_s - s.start_s)).toFixed(1));
      pts.push({t: s.start_s, v: 0}, {t: s.start_s, v: rate}, {t: s.pour_end_s, v: rate, mark: `${rate}g/s`}, {t: s.pour_end_s, v: 0});
      if (s.hold_end_s > s.pour_end_s) pts.push({t: s.hold_end_s, v: 0});
      prevG = s.target_g;
    }
  }
  return pts;
}

function pacerStateAt(tl, sec) {
  let prevG = 0;
  for (let i = 0; i < tl.length; i++) {
    const s = tl[i];
    if (sec <= s.hold_end_s || i === tl.length - 1) {
      const pourDur = Math.max(1, s.pour_end_s - s.start_s);
      const holdDur = Math.max(0, s.hold_end_s - s.pour_end_s);
      const rate = s.flow_gps || Number(((s.target_g - prevG) / pourDur).toFixed(1));
      if (sec < s.start_s) {
        return {
          idx: i, pouring: false, g: prevG, flow: 0, seg: s, segFrac: 0, phaseFrac: 0,
          remS: Math.ceil(s.start_s - sec), badge: `准备 ${s.label}`,
          action: `${Math.ceil(s.start_s - sec)}秒后起手注水`,
        };
      }
      if (sec <= s.pour_end_s) {
        const frac = Math.min(1, Math.max(0, (sec - s.start_s) / pourDur));
        const rem = Math.max(0, Math.ceil(s.pour_end_s - sec));
        const styleText = {
          center_spiral: '中心缓绕润湿',
          tight_spiral: '贴近液面绕小圈',
          center_steady: '中心细流稳注',
          gentle_pour: '压低壶嘴轻柔慢绕',
        }[s.style] || '轻柔稳定绕圈';
        const segTotal = Math.max(1, s.hold_end_s - s.start_s);
        return {
          idx: i, pouring: true, g: prevG + (s.target_g - prevG) * frac, flow: rate, seg: s,
          segFrac: Math.min(1, (sec - s.start_s) / segTotal), phaseFrac: frac, remS: rem,
          badge: `正在注水 · ${s.label}`,
          action: `${styleText}至 ${Math.round(s.target_g)}g（还剩 ${rem} 秒停手）`,
        };
      }
      const holdFrac = holdDur > 0 ? Math.min(1, Math.max(0, (sec - s.pour_end_s) / holdDur)) : 1;
      const rem = Math.max(0, Math.ceil(s.hold_end_s - sec));
      const isBloom = i === 0 && /闷蒸/.test(s.label || '');
      const isLast = i === tl.length - 1;
      const segTotal = Math.max(1, s.hold_end_s - s.start_s);
      const nextLbl = !isLast ? tl[i + 1].label : '';
      return {
        idx: i, pouring: false, g: s.target_g, flow: 0, seg: s,
        segFrac: Math.min(1, (sec - s.start_s) / segTotal), phaseFrac: holdFrac, remS: rem,
        badge: isLast ? '静待滴滤收尾' : (isBloom ? '停水闷蒸排气' : '停水等液面回落'),
        action: isLast
          ? (rem > 0 ? `不用再倒水，静待约 ${rem} 秒滴完` : '滴滤完成，移杯享用')
          : `停手等水位下落 · ${rem} 秒后进${nextLbl}`,
      };
    }
    prevG = s.target_g;
  }
  const last = tl[tl.length - 1];
  return {
    idx: tl.length - 1, pouring: false, g: last.target_g, flow: 0, seg: last,
    segFrac: 1, phaseFrac: 1, remS: 0, badge: '冲煮完成', action: '滴滤完成，移杯享用',
  };
}

function _initDripperSvg(svgEl) {
  const cx = 50, cy = 50;
  let ribs = '';
  for (let k = 0; k < 12; k++) {
    const a = (k * Math.PI) / 6;
    const x1 = (cx + Math.cos(a) * 32).toFixed(1), y1 = (cy + Math.sin(a) * 32).toFixed(1);
    const x2 = (cx + Math.cos(a) * 43).toFixed(1), y2 = (cy + Math.sin(a) * 43).toFixed(1);
    ribs += `<line x1="${x1}" y1="${y1}" x2="${x2}" y2="${y2}" stroke="#d5d8cc" stroke-width="1.2" stroke-linecap="round"/>`;
  }
  svgEl.innerHTML = `<circle cx="${cx}" cy="${cy}" r="45" fill="#fffef9" stroke="#c5cbbd" stroke-width="1.6"/>`
    + ribs
    + `<circle cx="${cx}" cy="${cy}" r="33" fill="#f3f1e9" stroke="#d5d8cc" stroke-width="1"/>`
    + `<circle cx="${cx}" cy="${cy}" r="30" fill="#6b4b35" opacity="0.16"/>`
    + `<circle data-role="water" cx="${cx}" cy="${cy}" r="22" fill="#385b43" opacity="0.14"/>`
    + `<circle data-role="guide" cx="${cx}" cy="${cy}" r="18" fill="none" stroke="#9aa895" stroke-width="1" stroke-dasharray="2.5 3"/>`
    + `<g data-role="pour">`
    + `<circle data-role="rip" cx="${cx}" cy="${cy}" r="6" fill="none" stroke="#385b43" stroke-width="1.3" opacity="0.5"/>`
    + `<circle data-role="glow" cx="${cx}" cy="${cy}" r="7" fill="#385b43" opacity="0.2"/>`
    + `<circle data-role="dot" cx="${cx}" cy="${cy}" r="4" fill="#385b43" stroke="#fffef9" stroke-width="1.6"/>`
    + `</g><g data-role="hold" display="none">`
    + `<circle data-role="pulse" cx="${cx}" cy="${cy}" r="10" fill="none" stroke="#c27d38" stroke-width="1.5" opacity="0.65"/>`
    + `<circle cx="${cx}" cy="${cy}" r="3.5" fill="#c27d38" opacity="0.85"/>`
    + `</g>`;
  const q = r => svgEl.querySelector(`[data-role="${r}"]`);
  svgEl._parts = {
    water: q('water'), guide: q('guide'), pour: q('pour'),
    rip: q('rip'), glow: q('glow'), dot: q('dot'),
    hold: q('hold'), pulse: q('pulse'),
  };
  return svgEl._parts;
}

function drawDripperSvg(svgEl, state, sec, maxG) {
  const cx = 50, cy = 50;
  const parts = svgEl._parts || _initDripperSvg(svgEl);
  const fillRatio = Math.min(1, Math.max(0.15, (state.g || 0) / Math.max(60, maxG || 300)));
  const waterR = state.pouring ? (22 + fillRatio * 10) : (21 + fillRatio * 7 * (1 - 0.35 * (state.phaseFrac || 0)));
  parts.water.setAttribute('r', waterR.toFixed(1));
  parts.water.setAttribute('fill', state.pouring ? '#385b43' : '#b8763e');
  parts.water.setAttribute('opacity', state.pouring ? '0.14' : '0.11');

  const style = state.seg?.style || 'tight_spiral';
  const guideR = style === 'center_steady' ? '5' : (style === 'center_spiral' ? '14' : '18');
  parts.guide.setAttribute('r', guideR);

  if (state.pouring) {
    parts.pour.removeAttribute('display');
    parts.hold.setAttribute('display', 'none');
    const rad = style === 'center_steady'
      ? 2.5 + 1.5 * Math.sin(sec * 3)
      : (style === 'tight_spiral' ? 9 + 7 * Math.sin(sec * 1.9) : 8 + 10 * Math.sin(sec * 1.6));
    const ang = sec * 3.0;
    const px = (cx + Math.cos(ang) * rad).toFixed(1);
    const py = (cy + Math.sin(ang) * rad).toFixed(1);
    const rip1 = 6 + ((sec * 14) % 10);
    const ripOp = Math.max(0.08, 0.55 - (rip1 - 6) * 0.045);
    const dotR = Math.min(6.2, Math.max(3.8, 2.8 + (state.flow || 4) * 0.4));
    parts.rip.setAttribute('cx', px); parts.rip.setAttribute('cy', py);
    parts.rip.setAttribute('r', rip1.toFixed(1)); parts.rip.setAttribute('opacity', ripOp.toFixed(2));
    parts.glow.setAttribute('cx', px); parts.glow.setAttribute('cy', py); parts.glow.setAttribute('r', (dotR + 3).toFixed(1));
    parts.dot.setAttribute('cx', px); parts.dot.setAttribute('cy', py); parts.dot.setAttribute('r', dotR.toFixed(1));
  } else {
    parts.pour.setAttribute('display', 'none');
    parts.hold.removeAttribute('display');
    const pulse = 10 + 5 * Math.sin(sec * 2.2);
    parts.pulse.setAttribute('r', pulse.toFixed(1));
  }
}

function _holdShortVerb(idx, total, label) {
  if (idx === total - 1) return '滤';
  if (idx === 0 && /闷蒸/.test(label || '')) return '闷';
  return '停';
}

function _holdFullVerb(idx, total, label) {
  if (idx === total - 1) return '滴滤';
  if (idx === 0 && /闷蒸/.test(label || '')) return '闷蒸';
  return '停水';
}

function _segDetailText(tl, idx) {
  const s = tl[idx];
  const pourDur = Math.max(1, Math.round(s.pour_end_s - s.start_s));
  const holdDur = Math.max(0, Math.round(s.hold_end_s - s.pour_end_s));
  const prevG = idx > 0 ? tl[idx - 1].target_g : 0;
  const flow = s.flow_gps || Number(((s.target_g - prevG) / Math.max(1, pourDur)).toFixed(1));
  const holdPart = holdDur > 0 ? ` · ${_holdFullVerb(idx, tl.length, s.label)} ${holdDur}秒` : '';
  return `${s.label}（${duration(s.start_s * 1000)}起）· 注水 ${pourDur}秒至 ${Math.round(s.target_g)}g（${flow}g/s）${holdPart}`;
}

function _vizNavIcon(kind) {
  const s = document.createElementNS(SVG_NS, 'svg');
  s.setAttribute('viewBox', '0 0 24 24');
  s.setAttribute('class', 'ic');
  s.setAttribute('aria-hidden', 'true');
  if (kind === 'play') {
    const p = document.createElementNS(SVG_NS, 'polygon');
    p.setAttribute('points', '6 4 20 12 6 20 6 4');
    s.append(p);
  } else if (kind === 'pause') {
    for (const x of [6, 14]) {
      const r = document.createElementNS(SVG_NS, 'rect');
      r.setAttribute('x', String(x)); r.setAttribute('y', '4'); r.setAttribute('width', '4'); r.setAttribute('height', '16');
      s.append(r);
    }
  } else if (kind === 'reset') {
    const p1 = document.createElementNS(SVG_NS, 'path');
    p1.setAttribute('d', 'M3 12a9 9 0 1 0 3-6.7L3 8');
    const p2 = document.createElementNS(SVG_NS, 'polyline');
    p2.setAttribute('points', '3 3 3 8 8 8');
    s.append(p1, p2);
  } else {
    const p = document.createElementNS(SVG_NS, 'polyline');
    p.setAttribute('points', kind === 'prev' ? '15 18 9 12 15 6' : '9 18 15 12 9 6');
    s.append(p);
  }
  return s;
}

function renderRecipeVisualizer(nextBox, tl, stepListEl) {
  stopPacer();
  if (!tl.length) return;
  const totalS = Math.max(30, tl[tl.length - 1].hold_end_s);
  const maxG = Math.max(60, tl[tl.length - 1].target_g);
  const many = tl.length >= 5;
  const viz = element('div', 'viz-wrap');

  const top = element('div', 'viz-top');
  top.append(element('span', 'viz-sub', `分段节奏 · ${tl.length}段 · ${Math.round(maxG)}g / ${duration(totalS * 1000)}`));
  const paceBtn = element('button', 'viz-demo-btn');
  paceBtn.type = 'button';
  const paceBtnLbl = element('span', '', '演示动画');
  paceBtn.append(_vizNavIcon('play'), paceBtnLbl);
  top.append(paceBtn);
  viz.append(top);

  const legend = element('div', 'viz-legend');
  const kPour = element('span', 'viz-key');
  kPour.append(element('i', 'viz-sw viz-sw-pour'), document.createTextNode('注水（克重）'));
  const kHold = element('span', 'viz-key');
  kHold.append(element('i', 'viz-sw viz-sw-hold'), document.createTextNode('停水 / 滴滤（秒）'));
  legend.append(kPour, kHold);
  viz.append(legend);

  const bar = element('div', 'viz-bar' + (many ? ' multi' : '') + (tl.length === 3 ? ' odd3' : ''));
  const segEls = [];
  let activeIdx = 0, lastHiIdx = -1, lastStageOpen = null;

  for (let i = 0; i < tl.length; i++) {
    const s = tl[i];
    const pourDur = Math.max(3, s.pour_end_s - s.start_s);
    const holdDur = Math.max(0, s.hold_end_s - s.pour_end_s);
    const group = element('button', 'viz-seg');
    group.type = 'button';
    if (!many) group.style.flex = String(pourDur + holdDur);
    group.setAttribute('aria-label', _segDetailText(tl, i));
    group.title = _segDetailText(tl, i);
    const track = element('div', 'viz-seg-track');
    const pEl = element('span', 'viz-pour');
    pEl.style.flex = String(pourDur);
    pEl.textContent = `${Math.round(s.target_g)}g`;
    track.append(pEl);
    if (holdDur > 0) {
      const hEl = element('span', 'viz-hold');
      hEl.style.flex = String(holdDur);
      hEl.textContent = `${_holdShortVerb(i, tl.length, s.label)}${Math.round(holdDur)}s`;
      track.append(hEl);
    }
    const cap = element('span', 'viz-cap', `${s.label} ${duration(s.start_s * 1000)}`);
    group.append(track, cap);
    group.addEventListener('click', () => onPickSeg(i));
    bar.append(group);
    segEls.push(group);
  }
  viz.append(bar);

  const inspect = element('div', 'viz-inspect');
  inspect.hidden = true;
  const inspectText = element('span', 'viz-inspect-text', _segDetailText(tl, 0));
  inspect.append(inspectText);
  viz.append(inspect);

  const stage = element('div', 'pacer-stage');
  stage.hidden = true;
  const main = element('div', 'pacer-main');
  const dsvg = document.createElementNS(SVG_NS, 'svg');
  dsvg.setAttribute('viewBox', '0 0 100 100');
  dsvg.setAttribute('class', 'pacer-svg');
  dsvg.setAttribute('aria-hidden', 'true');

  const hud = element('div', 'pacer-hud');
  const badge = element('span', 'pacer-badge', '准备注水');
  const scaleRow = element('div', 'pacer-scale');
  const pTime = element('strong', 'pacer-time', '0:00');
  const pGramWrap = element('span', 'pacer-gram');
  const pGramNum = element('b', '', '0.0');
  pGramWrap.append(pGramNum, element('small', '', 'g'));
  const pFlowWrap = element('span', 'pacer-flow');
  const pFlowNum = element('b', '', '0.0');
  pFlowWrap.append(pFlowNum, element('small', '', 'g/s'));
  scaleRow.append(pTime, pGramWrap, pFlowWrap);

  const pAct = element('p', 'pacer-act', '');
  const segBar = element('div', 'pacer-seg-bar');
  const segFill = element('i', '');
  segBar.append(segFill);
  hud.append(badge, scaleRow, pAct, segBar);
  main.append(dsvg, hud);

  const foot = element('div', 'pacer-foot');
  const scrub = document.createElement('input');
  scrub.type = 'range';
  scrub.className = 'pacer-scrub';
  scrub.min = '0';
  scrub.max = String(totalS);
  scrub.step = '0.5';
  scrub.value = '0';
  scrub.setAttribute('aria-label', '演示进度');

  const ctrl = element('div', 'pacer-ctrl');
  const btnPlay = element('button', 'viz-ctl-btn');
  btnPlay.type = 'button';
  btnPlay.setAttribute('aria-label', '暂停演示');
  btnPlay.append(_vizNavIcon('pause'));
  const speedSeg = element('div', 'pacer-speeds');
  speedSeg.setAttribute('role', 'group');
  speedSeg.setAttribute('aria-label', '演示倍速');
  const SPEEDS = [[1, '1x', '1倍实速'], [3, '3x', '3倍节奏'], [6, '6x', '6倍速览']];
  const speedBtns = SPEEDS.map(([val, lbl, tip]) => {
    const b = element('button', 'pacer-spd', lbl);
    b.type = 'button';
    b.title = tip;
    b.setAttribute('aria-pressed', String(val === 1));
    speedSeg.append(b);
    return [val, b];
  });
  const btnReset = element('button', 'viz-ctl-btn');
  btnReset.type = 'button';
  btnReset.setAttribute('aria-label', '重播演示');
  btnReset.append(_vizNavIcon('reset'));
  ctrl.append(btnPlay, scrub, speedSeg, btnReset);
  foot.append(ctrl);
  stage.append(main, foot);
  viz.append(stage);

  let sec = 0, running = false, speed = 1;
  function setPlayBtn(isRun) {
    btnPlay.replaceChildren(_vizNavIcon(isRun ? 'pause' : 'play'));
    btnPlay.setAttribute('aria-label', isRun ? '暂停演示' : '继续演示');
  }
  function highlightSeg(idx, showDetail = false) {
    activeIdx = idx;
    const stageOpen = !stage.hidden;
    if (showDetail || idx !== lastHiIdx || stageOpen !== lastStageOpen) {
      lastHiIdx = idx;
      lastStageOpen = stageOpen;
      segEls.forEach((el, k) => {
        el.classList.toggle('active', k === idx);
        el.classList.toggle('done', stageOpen && k < idx);
      });
      inspectText.textContent = _segDetailText(tl, idx);
      if (showDetail) inspect.hidden = false;
      if (stepListEl) {
        const sameCount = stepListEl.children.length === tl.length;
        [...stepListEl.children].forEach((li, k) => li.classList.toggle('active', sameCount && k === idx));
      }
    }
  }
  function updatePacerUi() {
    const st = pacerStateAt(tl, sec);
    pTime.textContent = duration(sec * 1000);
    pGramNum.textContent = st.g.toFixed(1);
    pFlowNum.textContent = st.flow.toFixed(1);
    badge.textContent = st.badge;
    badge.className = 'pacer-badge ' + (st.pouring ? 'pouring' : 'holding');
    pAct.textContent = st.action;
    pAct.classList.toggle('soon', !st.pouring && st.remS > 0 && st.remS <= 3 && st.idx < tl.length - 1);
    segFill.style.width = `${Math.round((st.phaseFrac || 0) * 100)}%`;
    segFill.className = st.pouring ? 'pouring' : 'holding';
    scrub.value = String(sec.toFixed(1));
    highlightSeg(st.idx, false);
    drawDripperSvg(dsvg, st, sec, maxG);
  }
  function startLoop() {
    stopPacer();
    running = true;
    setPlayBtn(true);
    pacerTimer = setInterval(() => {
      if (document.hidden) { stopPacer(); running = false; setPlayBtn(false); return; }
      sec = Math.min(totalS, sec + 0.1 * speed);
      updatePacerUi();
      if (sec >= totalS) { stopPacer(); running = false; setPlayBtn(false); }
    }, 100);
  }
  function onPickSeg(idx) {
    const seg = tl[idx];
    if (seg && $('timeline') && current) {
      pause();
      const maxS = Number($('timeline').max) || (current.duration_ms / 1000);
      const targetS = Math.min(maxS, Math.max(0, Number(seg.pour_end_s || seg.start_s || 0)));
      _activePhaseBand = {startMs: (seg.start_s || 0) * 1000, endMs: (seg.hold_end_s || seg.pour_end_s || 0) * 1000, label: seg.label || ''};
      $('timeline').value = String(targetS.toFixed(1));
      drawChart(false);
    }
    if (!stage.hidden) {
      sec = tl[idx].start_s;
      updatePacerUi();
      return;
    }
    highlightSeg(idx, true);
  }
  _highlightVizSegFn = idx => {
    if (idx >= 0 && idx < tl.length) highlightSeg(idx, true);
  };

  paceBtn.addEventListener('click', () => {
    if (!stage.hidden) {
      stopPacer(); running = false; stage.hidden = true;
      paceBtn.classList.remove('open');
      paceBtnLbl.textContent = '演示动画';
      highlightSeg(activeIdx, false);
      return;
    }
    stage.hidden = false;
    inspect.hidden = true;
    paceBtn.classList.add('open');
    paceBtnLbl.textContent = '收起演示';
    sec = 0;
    updatePacerUi();
    startLoop();
  });
  btnPlay.addEventListener('click', () => {
    if (running) { stopPacer(); running = false; setPlayBtn(false); }
    else { if (sec >= totalS) sec = 0; startLoop(); }
  });
  scrub.addEventListener('input', () => {
    sec = Number(scrub.value) || 0;
    updatePacerUi();
  });
  for (const [val, b] of speedBtns) {
    b.addEventListener('click', () => {
      speed = val;
      for (const [v, ob] of speedBtns) ob.setAttribute('aria-pressed', String(v === val));
    });
  }
  btnReset.addEventListener('click', () => { sec = 0; updatePacerUi(); if (!running) startLoop(); });

  _openPacerFn = () => {
    if (stage.hidden) {
      stage.hidden = false;
      inspect.hidden = true;
      paceBtn.classList.add('open');
      paceBtnLbl.textContent = '收起演示';
      sec = 0;
      updatePacerUi();
      startLoop();
    } else if (!running) {
      if (sec >= totalS) sec = 0;
      startLoop();
    }
    viz.scrollIntoView({behavior: 'smooth', block: 'center'});
    viz.classList.add('pulse');
    setTimeout(() => viz.classList.remove('pulse'), 900);
  };

  nextBox.append(viz);
}

const _tasteChangedBrews = new Set();

function _tasteGlyphSvg(key) {
  const s = document.createElementNS(SVG_NS, 'svg');
  s.setAttribute('viewBox', '0 0 24 24');
  s.setAttribute('class', 'ic');
  s.setAttribute('aria-hidden', 'true');
  const d = key === 'sour_weak'
    ? ['M12 3.2C8.4 8 6.5 11.2 6.5 14a5.5 5.5 0 1 0 11 0c0-2.8-1.9-6-5.5-10.8Z']
    : (key === 'balanced'
      ? ['M12 4a8 8 0 1 0 0 16 8 8 0 1 0 0-16Z', 'M9 12.2l2 2 4-4']
      : ['M12 3c2 2.8 5 5.2 5 9.2a5 5 0 1 1-10 0C7 8.2 10 5.8 12 3Z', 'M12 10v5']);
  for (const pStr of d) {
    const p = document.createElementNS(SVG_NS, 'path');
    p.setAttribute('d', pStr);
    s.append(p);
  }
  return s;
}

function focusBrewPhase(phaseKey) {
  if (!current || !current.duration_ms) return;
  if (_activePhaseKey === phaseKey) {
    _activePhaseKey = '';
    _activePhaseBand = null;
    if ($('timeline')) $('timeline').value = $('timeline').max;
    renderHeroSvgViz(current);
    drawChart(false);
    return;
  }
  _activePhaseKey = phaseKey;
  const totalMs = Math.max(1000, Number(current.duration_ms) || 120000);
  const tl = getActiveCoachingTimeline(current);
  let startMs = 0, endMs = totalMs, cursorS = totalMs / 1000, segIdx = -1, label = '';
  if (phaseKey === 'bloom') {
    label = '闷蒸段';
    if (tl.length) {
      startMs = (tl[0].start_s || 0) * 1000;
      endMs = Math.max(startMs + 10000, (tl[0].hold_end_s || 40) * 1000);
      cursorS = tl[0].pour_end_s || (endMs / 1000);
      segIdx = 0;
    } else {
      startMs = 0;
      endMs = Math.min(45000, Math.round(totalMs * 0.28));
      cursorS = Math.round(endMs / 1000);
    }
  } else if (phaseKey === 'flow') {
    label = '主注水段';
    if (tl.length >= 2) {
      const mid = Math.floor(tl.length / 2);
      startMs = (tl[1].start_s || 0) * 1000;
      endMs = (tl[Math.max(1, tl.length - 2)].hold_end_s || tl[mid].hold_end_s || 90) * 1000;
      cursorS = tl[mid].pour_end_s || ((startMs + endMs) / 2000);
      segIdx = mid;
    } else {
      startMs = Math.round(totalMs * 0.25);
      endMs = Math.round(totalMs * 0.72);
      cursorS = Math.round((startMs + endMs) / 2000);
    }
  } else {
    label = '收尾滴滤';
    if (tl.length) {
      const last = tl[tl.length - 1];
      startMs = (last.start_s || 0) * 1000;
      endMs = Math.max(totalMs, (last.hold_end_s || 0) * 1000);
      cursorS = Math.min(totalMs / 1000, last.pour_end_s || (totalMs * 0.85 / 1000));
      segIdx = tl.length - 1;
    } else {
      startMs = Math.round(totalMs * 0.72);
      endMs = totalMs;
      cursorS = Math.round(totalMs * 0.88 / 1000);
    }
  }
  _activePhaseBand = {startMs, endMs, label};
  pause();
  const maxS = Number($('timeline')?.max) || (totalMs / 1000);
  if ($('timeline')) $('timeline').value = String(Math.min(maxS, Math.max(0, cursorS)).toFixed(1));
  renderHeroSvgViz(current);
  drawChart(false);
  if (segIdx >= 0 && typeof _highlightVizSegFn === 'function') _highlightVizSegFn(segIdx);
}

function _scoreLevelText(val) {
  const n = Math.round(Number(val) || 0);
  if (n <= 1) return '偏差明显，建议重点调整';
  if (n === 2) return '略有偏差，下杯可微调';
  if (n === 3) return '基本及格，还可再稳';
  if (n === 4) return '节奏不错，接近理想';
  return '非常稳，可直接复现';
}

function _computeClientPhaseFacts(data) {
  const rawPts = Array.isArray(data?.points) ? data.points : [];
  const pts = rawPts.filter(p => p && p.w != null && p.t >= 500);
  if (pts.length < 3) return {};
  const flows = [];
  let j = 0;
  for (let i = 0; i < pts.length; i++) {
    while (j < i && pts[i].t - pts[j].t > 1000) j++;
    const dt = (pts[i].t - pts[j].t) / 1000;
    const fl = dt >= 0.25 ? ((pts[i].w - pts[j].w) / 100 / dt) : ((pts[i].f || 0) / 100);
    flows.push(Math.max(-5, Math.min(20, fl)));
  }
  const spans = [];
  let s0 = null;
  for (let i = 0; i < flows.length; i++) {
    if (flows[i] >= 0.9) { if (s0 == null) s0 = i; }
    else if (s0 != null) { spans.push([s0, i - 1]); s0 = null; }
  }
  if (s0 != null) spans.push([s0, flows.length - 1]);
  const merged = [];
  for (const [a, b] of spans) {
    if (merged.length && pts[a].t - pts[merged[merged.length - 1][1]].t < 2500) merged[merged.length - 1][1] = b;
    else merged.push([a, b]);
  }
  const phases = [];
  for (const [a, b] of merged) {
    const added = (pts[b].w - pts[a].w) / 100;
    const dur = Math.max(0.1, (pts[b].t - pts[a].t) / 1000);
    if (added < 8 || dur < 1) continue;
    const segF = flows.slice(a, b + 1).filter(x => x > 0.3);
    phases.push({
      startS: pts[a].t / 1000,
      endS: pts[b].t / 1000,
      endG: pts[b].w / 100,
      avgF: added / dur,
      peakF: segF.length ? Math.max(...segF) : 0,
    });
  }
  if (!phases.length) return {};
  const durS = Math.round((data.duration_ms || 0) / 1000);
  const bloomEndG = Math.round(phases[0].endG);
  const bloomPauseS = phases.length >= 2 ? Math.max(0, Math.round(phases[1].startS - phases[0].endS)) : null;
  const avgFlow = phases.reduce((s, p) => s + p.avgF, 0) / phases.length;
  const peakFlow = Math.max(...phases.map(p => p.peakF));
  const drawdownS = Math.max(0, Math.round(durS - phases[phases.length - 1].endS));
  return {pourCount: phases.length, bloomEndG, bloomPauseS, avgFlow, peakFlow, drawdownS, durS};
}

function _pickDiagnosisForPhase(diagList, key) {
  if (!Array.isArray(diagList) || !diagList.length) return '';
  const kws = key === 'bloom'
    ? ['闷蒸', '第一段', '第1段', '首段', '排气', '前段']
    : (key === 'flow'
      ? ['冲急', '流速', '峰值', '水流', '稳流', '节拍', '冲力']
      : ['收尾', '尾段', '滴完', '滴滤', '总时间', '尾韵', '后段']);
  for (const k of kws) {
    for (const line of diagList) {
      const s = String(line || '').trim();
      if (s.includes(k)) return s;
    }
  }
  return '';
}

function renderPhaseScoreExplain(data) {
  const box = $('phase-score-explain');
  if (!box) return;
  const tri = data?.ai_review?.triage;
  if (!_activePhaseKey || !tri || tri.bloom_score == null) {
    box.hidden = true;
    box.replaceChildren();
    return;
  }
  const metaMap = {
    bloom: {
      title: '闷蒸',
      score: tri.bloom_score,
      what: '看首段注水量与闷蒸排气停顿是否充分（一般首段约 25–45g、充分润湿粉层）',
    },
    flow: {
      title: '稳流',
      score: tri.flow_stability,
      what: '看注水流速与分段节奏是否平稳（手冲通常 3–6 g/s 较稳，超 8 g/s 易冲乱粉层）',
    },
    finish: {
      title: '收尾',
      score: tri.finish_cleanliness,
      what: '看末段停水后的滴滤是否干脆、总时长是否合适（避免拖尾堵塞或过快流完）',
    },
  };
  const info = metaMap[_activePhaseKey];
  if (!info) { box.hidden = true; return; }
  const facts = _computeClientPhaseFacts(data);
  let factStr = '';
  if (_activePhaseKey === 'bloom' && facts.bloomEndG) {
    factStr = `本杯实测：首段注至约 ${facts.bloomEndG}g` + (facts.bloomPauseS != null ? `，停顿约 ${facts.bloomPauseS} 秒` : '');
  } else if (_activePhaseKey === 'flow' && facts.peakFlow) {
    factStr = `本杯实测：共 ${facts.pourCount} 段注水，均速约 ${facts.avgFlow.toFixed(1)} g/s，峰值约 ${facts.peakFlow.toFixed(1)} g/s`;
  } else if (_activePhaseKey === 'finish' && facts.durS) {
    const m = Math.floor(facts.durS / 60), s = String(facts.durS % 60).padStart(2, '0');
    factStr = `本杯实测：总时长 ${m}:${s}` + (facts.drawdownS != null ? `，停水后滴滤约 ${facts.drawdownS} 秒` : '');
  }
  const diagQuote = _pickDiagnosisForPhase(data?.ai_review?.diagnosis, _activePhaseKey);
  const low = Number(info.score) <= 2;

  box.hidden = false;
  box.className = 'phase-explain' + (low ? ' warn' : '');
  box.replaceChildren();

  const head = element('div', 'phase-explain-head');
  const titleWrap = element('div', 'phase-explain-title');
  titleWrap.append(
    element('strong', '', `${info.title} ${info.score} / 5 分`),
    element('span', 'phase-explain-level', _scoreLevelText(info.score)),
  );
  const closeBtn = element('button', 'phase-explain-close', '×');
  closeBtn.type = 'button';
  closeBtn.setAttribute('aria-label', '关闭打分说明');
  closeBtn.addEventListener('click', () => {
    _activePhaseKey = null;
    _activePhaseBand = null;
    renderHeroSvgViz(current);
    drawChart(false);
  });
  head.append(titleWrap, closeBtn);
  box.append(head);
  box.append(element('p', 'phase-explain-what', info.what));
  if (factStr) box.append(element('p', 'phase-explain-fact', factStr));
  if (diagQuote) box.append(element('p', 'phase-explain-quote', `Leon 判读：${diagQuote}`));
}

function renderHeroSvgViz(data) {
  const host = $('hero-svg-viz');
  if (!host) return;
  host.replaceChildren();
  const tri = data?.ai_review?.triage;
  if (tri && tri.bloom_score != null && typeof buildScoreRingSvg === 'function') {
    const items = [
      ['bloom', '闷蒸', tri.bloom_score],
      ['flow', '稳流', tri.flow_stability],
      ['finish', '收尾', tri.finish_cleanliness],
    ];
    for (const [key, lbl, val] of items) {
      const btn = element('button', 'ring-btn' + (_activePhaseKey === key ? ' active' : ''));
      btn.type = 'button';
      btn.dataset.phase = key;
      btn.setAttribute('aria-pressed', String(_activePhaseKey === key));
      btn.title = `${lbl}打分`;
      btn.append(buildScoreRingSvg(lbl, val, 5));
      btn.addEventListener('click', () => focusBrewPhase(key));
      host.append(btn);
    }
    renderPhaseScoreExplain(data);
    return;
  }
  renderPhaseScoreExplain(null);
  const ratioVal = (data?.dose_g && data?.final_cg > 0) ? (data.final_cg / 100 / data.dose_g) : 0;
  const fillPct = ratioVal > 0 ? Math.min(1, Math.max(0.28, (ratioVal - 10) / 10)) : 0.6;
  const waterY = (38 - fillPct * 22).toFixed(1);
  const svg = document.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('viewBox', '0 0 96 52');
  svg.setAttribute('class', 'ratio-cup-svg');
  svg.setAttribute('aria-hidden', 'true');
  svg.innerHTML =
    `<path d="M12 10h34l-6 28H18L12 10Z" fill="#fffef9" stroke="#385b43" stroke-width="1.6" stroke-linejoin="round"/>`
    + `<path d="M17 ${waterY}h24l-2.5 14H19.5Z" fill="#385b43" opacity="0.22"/>`
    + `<path d="M19 34h20l-1 4H20Z" fill="#765336" opacity="0.45"/>`
    + `<text x="72" y="23" text-anchor="middle" fill="#385b43" font-family="Georgia,serif" font-size="11" font-weight="600">${ratioVal ? '1:' + ratioVal.toFixed(1) : '手冲'}</text>`
    + `<text x="72" y="37" text-anchor="middle" fill="#72756a" font-size="9.5">${data?.dose_g ? data.dose_g + 'g粉' : '曲线就绪'}</text>`;
  host.append(svg);
}

function renderHeroTaste(data) {
  const host = $('hero-taste');
  if (!host) return;
  if (!data || data._partial || data.practice || data.status === 'running') {
    host.hidden = true;
    host.replaceChildren();
    return;
  }
  const ta = data.ai_review?.taste_adjustments || {};
  const fb = (data.taste_feedback || '').trim();
  const opts = [
    {key: 'sour_weak', label: '偏酸 / 淡', tip: ta.if_sour_or_weak || '下杯可适当提温 2°C 或延长闷蒸 5 秒，拉高甜感与醇厚度。'},
    {key: 'balanced', label: '均衡刚好', tip: '这杯风味已落进甜区，下杯先稳住这套参数做复现，或按下方节奏微调提香。'},
    {key: 'bitter_astringent', label: '偏苦 / 涩', tip: ta.if_bitter_or_astringent || '下杯可降温 2°C、放低放柔后段水流，减少细粉扰动与尾段涩感。'},
  ];
  host.hidden = false;
  host.classList.toggle('mobile-collapsed', !fb);
  host.replaceChildren();

  const row = element('div', 'taste-inline-row');
  row.append(element('span', 'taste-inline-label', '口感'));

  const bar = element('div', 'taste-cal-bar');
  bar.setAttribute('role', 'group');
  bar.setAttribute('aria-label', '口味校准');
  for (const o of opts) {
    const active = fb === o.key;
    const btn = element('button', 'taste-cal-btn' + (active ? ' active' : ''));
    btn.type = 'button';
    btn.setAttribute('aria-pressed', String(active));
    btn.append(active ? svgIcon('check', false) : _tasteGlyphSvg(o.key), element('span', '', o.label));
    btn.addEventListener('click', () => selectTasteFeedback(data.id, active ? '' : o.key, o.label));
    bar.append(btn);
  }
  row.append(bar);
  host.append(row);

  const picked = opts.find(o => o.key === fb);
  if (picked && _tasteChangedBrews.has(data.id)) {
    const panel = element('div', 'taste-cal-panel');
    panel.append(element('p', 'taste-cal-tip', picked.tip));
    host.append(panel);
  }
}

function setHeroPrimary(label, iconKind, onClick, isTastingAction = false) {
  const btn = $('hero-primary-btn');
  const lbl = $('hero-primary-label');
  const icWrap = $('hero-primary-icon');
  if (!btn || !lbl) return;
  lbl.textContent = label;
  if (icWrap) {
    icWrap.replaceChildren();
    if (iconKind === 'play') icWrap.append(_vizNavIcon('play'));
    else if (iconKind) icWrap.append(svgIcon(iconKind, false));
  }
  const tasteBtn = $('hero-tasting-btn');
  if (tasteBtn) tasteBtn.hidden = Boolean(isTastingAction);
  _heroPrimaryAction = onClick;
}

function renderHeroCoaching(data) {
  const box = $('hero-takeaway');
  if (!box) return;
  box.replaceChildren();
  box.className = 'hero-takeaway';

  if (!data || data._partial) {
    box.hidden = true;
    setHeroPrimary('看曲线', '', () => $('chart-card')?.scrollIntoView({behavior: 'smooth', block: 'start'}));
    return;
  }

  const rv = data.ai_review;
  const tl = getActiveCoachingTimeline(data);

  if (data.status === 'running') {
    box.hidden = false;
    box.classList.add('live-note');
    const head = element('div', 'hero-takeaway-head');
    const lbl = element('span', 'hero-takeaway-label');
    lbl.append(svgIcon('spark', false), element('span', '', '正在实时记录'));
    head.append(lbl);
    box.append(head, element('p', 'hero-takeaway-text', '实时记录中'));
    setHeroPrimary('看曲线', '', () => $('chart-card')?.scrollIntoView({behavior: 'smooth', block: 'start'}));
    return;
  }

  if (data.practice) {
    box.hidden = false;
    box.classList.add('pending');
    box.append(element('span', '', '短练习 / 试水记录'));
    setHeroPrimary('看记录', '', () => {
      const formal = visibleBrews().find(b => !b.practice);
      if (mobileMq.matches) $('brew-picker-btn')?.click();
      else if (formal) selectBrew(formal.id);
      else $('chart-card')?.scrollIntoView({behavior: 'smooth', block: 'start'});
    });
    return;
  }

  if (rv && rv.status === 'pending') {
    box.hidden = false;
    box.classList.add('pending');
    box.append(element('span', 'ai-spinner'), element('span', '', 'Leon 正在复盘...'));
    setHeroPrimary('写品鉴', 'comment', () => {
      if (typeof applyBrewRole === 'function') applyBrewRole('taster');
      $('tasting-section')?.scrollIntoView({behavior: 'smooth', block: 'start'});
      setTimeout(() => $('comment-content')?.focus({preventScroll: true}), 250);
    }, true);
    return;
  }

  if (rv && rv.status === 'ready') {
    const focus = rv.next_recipe?.focus || rv.summary || '';
    if (focus || rv.extraction_tendency) {
      box.hidden = false;
      const head = element('div', 'hero-takeaway-head');
      const lbl = element('span', 'hero-takeaway-label');
      lbl.append(svgIcon('spark', false), element('span', '', 'Leon 下杯重点'));
      head.append(lbl);
      if (rv.extraction_tendency) head.append(element('span', 'ai-tendency', rv.extraction_tendency));
      box.append(head);
      if (focus) box.append(element('p', 'hero-takeaway-text', focus));
    } else {
      box.hidden = true;
    }
    const canRecord = typeof openBrewTimerSheet === 'function'
      && !(typeof isCurrentSpaceReadOnly === 'function' && isCurrentSpaceReadOnly());
    if (tl.length && canRecord) {
      setHeroPrimary('冲下一杯', 'play', () => launchCoachedTimer(data));
    } else if (tl.length && _openPacerFn) {
      setHeroPrimary('冲下一杯', 'play', () => { if (_openPacerFn) _openPacerFn(); });
    } else {
      setHeroPrimary('写品鉴', 'comment', () => {
        if (typeof applyBrewRole === 'function') applyBrewRole('taster');
        $('tasting-section')?.scrollIntoView({behavior: 'smooth', block: 'start'});
        setTimeout(() => $('comment-content')?.focus({preventScroll: true}), 250);
      }, true);
    }
    return;
  }

  if (!rv && data.ai_enabled) {
    box.hidden = true;
    setHeroPrimary('请复盘', 'spark', () => triggerReview(data.id));
    return;
  }

  box.hidden = true;
  setHeroPrimary('写品鉴', 'comment', () => {
    if (typeof applyBrewRole === 'function') applyBrewRole('taster');
    $('tasting-section')?.scrollIntoView({behavior: 'smooth', block: 'start'});
    setTimeout(() => $('comment-content')?.focus({preventScroll: true}), 250);
  }, true);
}

function renderReview(data) {
  _openPacerFn = null;
  _highlightVizSegFn = null;
  if (!data || _chartScene?.brewId !== data.id) {
    _activePhaseKey = '';
    _activePhaseBand = null;
  }
  const sec = $('ai-section');
  const body = $('ai-body');
  const rerun = $('ai-rerun');
  const rv = data.ai_review;
  renderHeroSvgViz(data);
  renderHeroTaste(data);
  const belowGrid = $('below-hero-grid');
  if (data.practice || (!data.ai_enabled && !rv)) {
    sec.hidden = true;
    if (belowGrid) belowGrid.classList.add('single-col');
    renderHeroCoaching(data);
    return;
  }
  body.replaceChildren();
  const limitReached = Boolean(rv && rv.max_runs > 0 && rv.run_count >= rv.max_runs);
  const running = data.status === 'running';
  if (!rv) {
    rerun.hidden = true;
    rerun.classList.remove('stale');
    if (running) {
      sec.hidden = false;
      if (belowGrid) belowGrid.classList.remove('single-col');
      const box = element('div', 'ai-pending');
      box.append(element('span', '', '冲煮结束后自动分析'));
      body.append(box);
    } else {
      sec.hidden = true;
      if (belowGrid) belowGrid.classList.add('single-col');
    }
    renderHeroCoaching(data);
    return;
  }
  sec.hidden = false;
  if (belowGrid) belowGrid.classList.remove('single-col');
  rerun.hidden = !data.ai_enabled || rv.status === 'pending' || running || limitReached;
  rerun.disabled = false;
  const revAt = Number(rv.updated_ms || 0);
  const hasNewComment = (data.comments || []).some(c => Number(c.created_ms || 0) > revAt);
  const isStale = Boolean(!rerun.hidden && rv.status === 'ready' && (hasNewComment || _tasteChangedBrews.has(data.id)));
  rerun.classList.toggle('stale', isStale);
  rerun.title = isStale ? '更新配方' : '重算配方';

  if (rv.status === 'pending') {
    const box = element('div', 'ai-pending');
    box.append(element('span', 'ai-spinner'), element('span', '', 'Leon 正在结合曲线、豆卡与品鉴琢磨下一壶...'));
    body.append(box);
    renderHeroCoaching(data);
    return;
  }
  if (rv.status === 'skipped') {
    body.append(element('p', 'muted-sm', rv.summary || '非正式冲煮，未触发点评'));
    renderHeroCoaching(data);
    return;
  }
  if (rv.status === 'error') {
    body.append(element('p', 'muted-sm', '复盘暂未就绪，可稍后刷新查看。'));
    renderHeroCoaching(data);
    return;
  }

  const nr = rv.next_recipe;
  if (nr && (nr.focus || (nr.steps && nr.steps.length))) {
    const nextBox = element('div', 'ai-next');
    if (nr.params) nextBox.append(element('p', 'ai-next-params', nr.params));
    let ol = null;
    if (nr.steps && nr.steps.length) {
      ol = document.createElement('ol');
      for (const step of nr.steps) ol.append(element('li', '', step));
    }
    const tl = getActiveCoachingTimeline(data);
    if (tl.length && typeof renderRecipeVisualizer === 'function') renderRecipeVisualizer(nextBox, tl, ol);
    if (ol) nextBox.append(ol);
    body.append(nextBox);
  } else if (rv.next_steps && rv.next_steps.length) {
    const nextBox = element('div', 'ai-next');
    nextBox.append(element('span', 'ai-next-label', '下一杯调优'));
    const ul = document.createElement('ul');
    for (const step of rv.next_steps) ul.append(element('li', '', step));
    nextBox.append(ul);
    body.append(nextBox);
  }

  const hasDiag = Boolean(rv.summary || (rv.diagnosis && rv.diagnosis.length));
  if (hasDiag) {
    const fold = document.createElement('details');
    fold.className = 'ai-fold';
    const sum = document.createElement('summary');
    sum.className = 'ai-fold-head';
    const left = element('span', 'ai-fold-left');
    left.append(element('span', 'ai-fold-title', '这壶详细复盘'));
    if (rv.extraction_tendency) left.append(element('span', 'ai-tendency', rv.extraction_tendency));
    const chev = document.createElementNS(SVG_NS, 'svg');
    chev.setAttribute('class', 'ic ai-fold-chev');
    chev.setAttribute('viewBox', '0 0 24 24');
    chev.setAttribute('aria-hidden', 'true');
    const pl = document.createElementNS(SVG_NS, 'polyline');
    pl.setAttribute('points', '6 9 12 15 18 9');
    chev.append(pl);
    sum.append(left, chev);
    fold.append(sum);

    const inner = element('div', 'ai-fold-body');
    if (rv.summary) inner.append(element('p', 'ai-summary', rv.summary));
    if (rv.diagnosis && rv.diagnosis.length) {
      const ul = element('ul', 'ai-list');
      for (const line of rv.diagnosis) ul.append(element('li', '', line));
      inner.append(ul);
    }
    fold.append(inner);
    body.append(fold);
  }
  renderHeroCoaching(data);
}

async function selectTasteFeedback(id, value, label) {
  if (!current || current.id !== id) return;
  const prev = current.taste_feedback || '';
  current.taste_feedback = value;
  if (value) _tasteChangedBrews.add(id); else _tasteChangedBrews.delete(id);
  renderReview(current);
  cacheDetail(current, true);
  persistCurrentSnapshot();
  toast(value ? `已记住「${label}」，下杯冲煮将自动参照` : '已取消味道标记');
  beginMutation();
  try {
    const data = normalizeDetail(await api(`/api/brews/${id}?compact=1&no_bean_card=1`, {taste_feedback: value}));
    if (data._versions) applyReturnedVersions(data._versions);
    cacheDetail(data, true);
    if (current && current.id === id) {
      current.taste_feedback = data.taste_feedback;
      if (data.ver) current.ver = data.ver;
      renderReview(current);
    }
    brews = brews.map(b => b.id === id ? {...b, taste_feedback: data.taste_feedback, ver: data.ver || b.ver} : b);
    persistCurrentSnapshot();
  } catch (error) {
    if (current && current.id === id) {
      current.taste_feedback = prev;
      if (prev) _tasteChangedBrews.add(id); else _tasteChangedBrews.delete(id);
      renderReview(current);
      cacheDetail(current, true);
      persistCurrentSnapshot();
    } else {
      const cached = lruGetDetail(id);
      if (cached) { cached.taste_feedback = prev; cacheDetail(cached, true); }
    }
    toast(error.message);
  } finally {
    endMutation();
  }
}

async function triggerReview(id) {
  const rerun = $('ai-rerun');
  if (rerun) rerun.disabled = true;
  const prevReview = (current && current.id === id) ? current.ai_review : null;
  _tasteChangedBrews.delete(id);
  if (current && current.id === id) {
    current.ai_review = {...(prevReview || {}), status: 'pending'};
    renderReview(current);
  }
  toast('Leon 正在重新看这杯曲线...');
  abortActivePoll();
  try {
    const data = normalizeDetail(await api(`/api/brews/${id}/review`, {}));
    if (data._versions) applyReturnedVersions(data._versions);
    detailCache.delete(id);
    if (current && current.id === id) {
      current = data;
      renderReview(current);
    }
    pollDelayMs = 1200;
    schedulePoll(350);
  } catch (error) {
    if (current && current.id === id) {
      current.ai_review = prevReview;
      renderReview(current);
    }
    toast(error.message);
  } finally {
    if (rerun) rerun.disabled = false;
  }
}

if ($('ai-rerun')) $('ai-rerun').addEventListener('click', () => { if (current) triggerReview(current.id); });
if ($('hero-primary-btn')) $('hero-primary-btn').addEventListener('click', () => { if (typeof _heroPrimaryAction === 'function') _heroPrimaryAction(); });
initChartPointerScrub();
