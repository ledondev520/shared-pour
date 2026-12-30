'use strict';
let latteList = [];
let lastLatteSig = '';
let pendingLattePhoto = null;
let selectedLattePattern = '';
let latteAiEnabled = false;
let latteCompareOpen = false;
let latteCompareLeftId = null;
let latteCompareRightId = null;
let latteCompareMode = 'side';
let latteCurtainPct = 50;
let latteActiveDim = null;
let openLatteDetailId = null;

const LATTE_PATTERNS = ['爱心', '郁金香', '树叶', '天鹅', '组合图', '自由练习'];
const LATTE_SCORE_LABELS = [
  ['foam', '奶泡'],
  ['contrast', '对比'],
  ['symmetry', '对称'],
  ['pull_through', '收尾'],
];

function markLatteDirty() {
  lastLatteSig = '';
}

function buildScoreRingSvg(label, val, maxVal = 5) {
  const num = Math.max(0, Math.min(maxVal, Number(val) || 0));
  const r = 16;
  const c = 2 * Math.PI * r;
  const frac = maxVal > 0 ? num / maxVal : 0;
  const offset = (c * (1 - frac)).toFixed(1);
  const stroke = num <= 2 ? '#c27d38' : (num === 3 ? '#7c8a66' : '#385b43');
  const wrap = element('div', 'ring-item');
  const svg = document.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('viewBox', '0 0 42 42');
  svg.setAttribute('class', 'ring-svg');
  svg.setAttribute('aria-hidden', 'true');
  const txt = Number.isInteger(num) ? String(num) : num.toFixed(1);
  const fz = txt.length >= 3 ? '9.8' : '12';
  svg.innerHTML =
    `<circle cx="21" cy="21" r="${r}" fill="none" stroke="#e4e6dc" stroke-width="3.6"/>`
    + `<circle cx="21" cy="21" r="${r}" fill="none" stroke="${stroke}" stroke-width="3.6" stroke-linecap="round" `
    + `stroke-dasharray="${c.toFixed(1)}" stroke-dashoffset="${offset}" transform="rotate(-90 21 21)"/>`
    + `<text x="21" y="${txt.length >= 3 ? '24.4' : '25'}" text-anchor="middle" fill="#292e25" font-family="Georgia,serif" font-size="${fz}" font-weight="600">${txt}</text>`;
  wrap.append(svg, element('span', 'ring-label', label));
  return wrap;
}

function buildLatteSparkline(reviewed) {
  const pts = [...reviewed].reverse().slice(-10);
  const w = 520, h = 74, padX = 28, padTop = 22, padBot = 10;
  const dimMeta = latteActiveDim ? LATTE_SCORE_LABELS.find(([k]) => k === latteActiveDim) : null;
  const scores = pts.map(a => dimMeta
    ? Number(a.critique?.scores?.[dimMeta[0]] || 0)
    : Number(a.critique?.overall_score || 60));
  const lo = dimMeta ? 0.5 : Math.max(30, Math.min(...scores) - 8);
  const hi = dimMeta ? 5.5 : Math.min(100, Math.max(...scores) + 8);
  const span = Math.max(dimMeta ? 4 : 12, hi - lo);
  const x = i => pts.length === 1 ? w / 2 : padX + ((w - padX * 2) * i) / (pts.length - 1);
  const y = s => h - padBot - ((h - padTop - padBot) * (s - lo)) / span;
  const strokeCol = dimMeta ? '#c27d38' : '#385b43';
  const gradId = dimMeta ? 'latte-sp-dim' : 'latte-sp-g';

  let d = '';
  pts.forEach((p, i) => {
    const px = x(i).toFixed(1), py = y(scores[i]).toFixed(1);
    d += (i === 0 ? 'M' : 'L') + px + ' ' + py + ' ';
  });
  const area = d + `L${x(pts.length - 1).toFixed(1)} ${(h - 4).toFixed(1)} L${x(0).toFixed(1)} ${(h - 4).toFixed(1)} Z`;

  const wrap = element('div', 'latte-spark-wrap');
  const svg = document.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('viewBox', `0 0 ${w} ${h}`);
  svg.setAttribute('class', 'latte-spark-svg interactive');
  svg.setAttribute('tabindex', '0');
  svg.setAttribute('role', 'slider');
  svg.setAttribute('aria-label', dimMeta ? `最近 ${pts.length} 次拉花${dimMeta[1]}得分趋势，左右键或滑动查看` : `最近 ${pts.length} 次拉花总分趋势，左右键或滑动查看`);
  svg.setAttribute('aria-valuemin', '1');
  svg.setAttribute('aria-valuemax', String(pts.length));
  svg.setAttribute('aria-valuenow', String(pts.length));

  const readout = element('div', 'latte-spark-readout');
  let activeIdx = pts.length - 1;

  const paint = (idx) => {
    activeIdx = Math.max(0, Math.min(pts.length - 1, idx));
    svg.setAttribute('aria-valuenow', String(activeIdx + 1));
    let circles = '';
    const ax = x(activeIdx).toFixed(1);
    circles += `<line x1="${ax}" y1="${padTop - 2}" x2="${ax}" y2="${h - padBot}" stroke="${strokeCol}" stroke-width="1.2" stroke-dasharray="2.5 2.5" opacity="0.55"/>`;
    pts.forEach((p, i) => {
      const isAct = i === activeIdx;
      const isLast = i === pts.length - 1;
      const cx = x(i).toFixed(1), cy = y(scores[i]).toFixed(1);
      const ly = Math.max(13, y(scores[i]) - (isAct ? 10.5 : 8)).toFixed(1);
      if (isAct) circles += `<circle cx="${cx}" cy="${cy}" r="7.5" fill="${strokeCol}" opacity="0.16"/>`;
      circles += `<circle cx="${cx}" cy="${cy}" r="${isAct ? 4.4 : 2.8}" fill="${isAct || isLast ? strokeCol : '#fffef9'}" stroke="${strokeCol}" stroke-width="1.9"/>`;
      if (isAct || isLast || i === 0 || pts.length <= 6) {
        circles += `<text x="${cx}" y="${ly}" text-anchor="middle" fill="${isAct ? strokeCol : '#72756a'}" font-family="Georgia,serif" font-size="${isAct ? '11.5' : '10.5'}" font-weight="${isAct ? '700' : '500'}">${scores[i]}</text>`;
      }
    });
    svg.innerHTML =
      `<defs><linearGradient id="${gradId}" x1="0" y1="0" x2="0" y2="1"><stop offset="0%" stop-color="${strokeCol}" stop-opacity="0.22"/><stop offset="100%" stop-color="${strokeCol}" stop-opacity="0.01"/></linearGradient></defs>`
      + `<line x1="${padX}" y1="${h - padBot}" x2="${w - padX}" y2="${h - padBot}" stroke="#e3e5db" stroke-dasharray="3 4"/>`
      + `<path d="${area}" fill="url(#${gradId})"/>`
      + `<path d="${d}" fill="none" stroke="${strokeCol}" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"/>`
      + circles;

    const p = pts[activeIdx];
    const pat = p.title || p.critique?.detected_pattern || p.pattern || '拉花';
    const sc = p.critique?.scores || {};
    const scoreTxt = dimMeta
      ? `${dimMeta[1]} ${scores[activeIdx]}/5（总 ${p.critique?.overall_score ?? '—'} 分）`
      : `总分 ${scores[activeIdx]} · 奶泡${sc.foam ?? '-'} 对比${sc.contrast ?? '-'} 对称${sc.symmetry ?? '-'} 收尾${sc.pull_through ?? '-'}`;
    readout.replaceChildren(
      element('span', 'latte-spark-meta', `${date(p.created_ms).slice(0, 5)} · ${pat} · ${scoreTxt}`),
      element('span', 'latte-spark-cta', '点此看详情 ›'),
    );
  };

  const idxFromClientX = (clientX) => {
    const rect = svg.getBoundingClientRect();
    if (!rect.width || pts.length <= 1) return 0;
    const vx = ((clientX - rect.left) / rect.width) * w;
    let best = 0, bestD = Infinity;
    for (let i = 0; i < pts.length; i++) {
      const dist = Math.abs(x(i) - vx);
      if (dist < bestD) { bestD = dist; best = i; }
    }
    return best;
  };

  svg.addEventListener('pointermove', ev => paint(idxFromClientX(ev.clientX)));
  svg.addEventListener('pointerdown', ev => paint(idxFromClientX(ev.clientX)));
  svg.addEventListener('click', () => {
    if (pts[activeIdx]) openLatteDetailSheet(pts[activeIdx]);
  });
  readout.addEventListener('click', () => {
    if (pts[activeIdx]) openLatteDetailSheet(pts[activeIdx]);
  });
  svg.addEventListener('keydown', ev => {
    if (ev.key === 'ArrowLeft') { ev.preventDefault(); paint(activeIdx - 1); }
    else if (ev.key === 'ArrowRight') { ev.preventDefault(); paint(activeIdx + 1); }
    else if (ev.key === 'Enter' || ev.key === ' ') {
      ev.preventDefault();
      if (pts[activeIdx]) openLatteDetailSheet(pts[activeIdx]);
    }
  });

  paint(pts.length - 1);
  wrap.append(svg, readout);
  return wrap;
}

function openLatteCompareWith(item) {
  if (!item || latteList.length < 2) return;
  const newest = latteList[0];
  if (item.id === newest.id) {
    latteCompareRightId = newest.id;
    latteCompareLeftId = latteList[1].id;
  } else {
    latteCompareLeftId = item.id;
    latteCompareRightId = newest.id;
  }
  latteCompareOpen = true;
  closeLatteDetailSheet();
  markLatteDirty();
  renderLatteWall(true);
  $('latte-compare')?.scrollIntoView({behavior: 'smooth', block: 'nearest'});
}

function _buildLatteSelect(side, picked, otherId) {
  const sel = document.createElement('select');
  sel.setAttribute('aria-label', side);
  for (const a of latteList) {
    const opt = document.createElement('option');
    opt.value = String(a.id);
    const sc = a.critique?.overall_score != null ? ` · ${a.critique.overall_score}分` : '';
    opt.textContent = `${date(a.created_ms).slice(0, 5)} · ${a.critique?.detected_pattern || a.pattern || '拉花'}${sc}`;
    sel.append(opt);
  }
  sel.value = String(picked.id);
  sel.addEventListener('change', () => {
    const nid = Number(sel.value);
    if (side === '较早一杯') {
      latteCompareLeftId = nid;
      if (latteCompareLeftId === otherId) latteCompareRightId = picked.id;
    } else {
      latteCompareRightId = nid;
      if (latteCompareRightId === otherId) latteCompareLeftId = picked.id;
    }
    buildLatteComparePanel();
  });
  return sel;
}

function buildLatteComparePanel() {
  const host = $('latte-compare');
  if (!host) return;
  if (!latteCompareOpen || latteList.length < 2) {
    host.hidden = true;
    host.replaceChildren();
    return;
  }
  const ids = latteList.map(a => a.id);
  if (!ids.includes(latteCompareRightId)) latteCompareRightId = latteList[0].id;
  if (!ids.includes(latteCompareLeftId) || latteCompareLeftId === latteCompareRightId) {
    latteCompareLeftId = (latteList.find(a => a.id !== latteCompareRightId) || latteList[1]).id;
  }
  const left = latteList.find(a => a.id === latteCompareLeftId) || latteList[1];
  const right = latteList.find(a => a.id === latteCompareRightId) || latteList[0];

  host.hidden = false;
  host.replaceChildren();

  const bar = element('div', 'section-bar latte-cmp-bar');
  const titleWrap = element('div', 'ai-title');
  titleWrap.append(element('h3', '', '前后两杯对比'));
  if (left.critique?.overall_score != null && right.critique?.overall_score != null) {
    const diff = right.critique.overall_score - left.critique.overall_score;
    const tag = element('span', 'latte-delta' + (diff < 0 ? ' down' : ''),
      `${left.critique.overall_score} → ${right.critique.overall_score} 分 (${diff > 0 ? '+' : ''}${diff})`);
    titleWrap.append(tag);
  }
  const modeWrap = element('div', 'latte-cmp-modes');
  for (const [mKey, mLbl] of [['side', '并排对照'], ['curtain', '叠图拉帘']]) {
    const mb = element('button', 'latte-cmp-mode-btn' + (latteCompareMode === mKey ? ' selected' : ''), mLbl);
    mb.type = 'button';
    mb.setAttribute('aria-pressed', String(latteCompareMode === mKey));
    mb.addEventListener('click', () => {
      if (latteCompareMode === mKey) return;
      latteCompareMode = mKey;
      buildLatteComparePanel();
    });
    modeWrap.append(mb);
  }
  bar.append(titleWrap, modeWrap);
  host.append(bar);

  if (latteCompareMode === 'curtain') {
    const pickRow = element('div', 'latte-curtain-picks');
    pickRow.append(_buildLatteSelect('较早一杯', left, right.id), _buildLatteSelect('对照杯', right, left.id));
    host.append(pickRow);

    const stage = element('div', 'latte-curtain-stage');
    const rightImg = element('img', 'latte-curtain-img');
    rightImg.src = right.image_url || right.image_thumb_url;
    rightImg.alt = `对照杯 ${right.pattern || '拉花'}`;
    rightImg.draggable = false;

    const leftLayer = element('div', 'latte-curtain-left');
    const leftImg = element('img', 'latte-curtain-img');
    leftImg.src = left.image_url || left.image_thumb_url;
    leftImg.alt = `较早一杯 ${left.pattern || '拉花'}`;
    leftImg.draggable = false;
    leftLayer.append(leftImg);

    const leftTag = element('span', 'latte-score-badge latte-curtain-tag-l',
      `左 · ${left.critique?.overall_score != null ? `${left.critique.overall_score}分` : date(left.created_ms).slice(0, 5)}`);
    const rightTag = element('span', 'latte-score-badge latte-curtain-tag-r',
      `右 · ${right.critique?.overall_score != null ? `${right.critique.overall_score}分` : date(right.created_ms).slice(0, 5)}`);

    const divider = element('div', 'latte-curtain-divider');
    const knob = element('button', 'latte-curtain-knob', '◂▸');
    knob.type = 'button';
    knob.setAttribute('role', 'slider');
    knob.setAttribute('aria-label', '拖动拉帘对比前后两杯拉花');
    knob.setAttribute('aria-valuemin', '5');
    knob.setAttribute('aria-valuemax', '95');
    divider.append(knob);

    const applyPct = pct => {
      latteCurtainPct = Math.max(5, Math.min(95, Math.round(pct)));
      leftLayer.style.clipPath = `inset(0 ${100 - latteCurtainPct}% 0 0)`;
      divider.style.left = `${latteCurtainPct}%`;
      knob.setAttribute('aria-valuenow', String(latteCurtainPct));
    };
    applyPct(latteCurtainPct);

    const updateFromClientX = cx => {
      const rect = stage.getBoundingClientRect();
      if (!rect.width) return;
      applyPct(((cx - rect.left) / rect.width) * 100);
    };

    let dragging = false;
    stage.addEventListener('pointerdown', ev => {
      if (ev.button !== 0 && ev.pointerType === 'mouse') return;
      dragging = true;
      stage.setPointerCapture?.(ev.pointerId);
      updateFromClientX(ev.clientX);
    });
    stage.addEventListener('pointermove', ev => {
      if (!dragging) return;
      updateFromClientX(ev.clientX);
    });
    const endDrag = ev => {
      if (!dragging) return;
      dragging = false;
      stage.releasePointerCapture?.(ev.pointerId);
    };
    stage.addEventListener('pointerup', endDrag);
    stage.addEventListener('pointercancel', endDrag);
    knob.addEventListener('keydown', ev => {
      if (ev.key === 'ArrowLeft') { ev.preventDefault(); applyPct(latteCurtainPct - 5); }
      else if (ev.key === 'ArrowRight') { ev.preventDefault(); applyPct(latteCurtainPct + 5); }
    });

    stage.append(rightImg, leftLayer, leftTag, rightTag, divider);
    host.append(stage);
  } else {
    const cols = element('div', 'latte-compare-cols');
    for (const [side, picked, otherId] of [['较早一杯', left, right.id], ['对照杯', right, left.id]]) {
      const col = element('div', 'latte-compare-col');
      const sel = _buildLatteSelect(side, picked, otherId);
      const frame = element('div', 'latte-compare-media');
      const img = element('img', 'latte-photo');
      img.src = picked.image_thumb_url || picked.image_url;
      img.alt = picked.pattern || '拉花对比图';
      img.addEventListener('click', () => openLatteDetailSheet(picked));
      frame.append(img);
      if (picked.critique?.overall_score != null) {
        frame.append(element('span', 'latte-score-badge', `${picked.critique.overall_score} 分`));
      }
      col.append(sel, frame);
      if (picked.critique?.verdict) col.append(element('p', 'latte-compare-verdict', picked.critique.verdict));
      cols.append(col);
    }
    host.append(cols);
  }

  if (left.critique?.scores && right.critique?.scores) {
    const diffs = element('div', 'latte-compare-bars');
    for (const [k, lbl] of LATTE_SCORE_LABELS) {
      const a = Number(left.critique.scores[k] || 0);
      const b = Number(right.critique.scores[k] || 0);
      const d = b - a;
      const cell = element('div', 'cmp-bar-cell');
      const head = element('div', 'cmp-bar-head');
      const deltaTxt = d === 0 ? '持平' : `${d > 0 ? '+' : ''}${d}`;
      const badge = element('b', d > 0 ? 'up' : (d < 0 ? 'down' : ''), `${a}→${b} (${deltaTxt})`);
      head.append(element('span', '', lbl), badge);
      const svg = document.createElementNS(SVG_NS, 'svg');
      svg.setAttribute('viewBox', '0 0 120 14');
      svg.setAttribute('class', 'cmp-bar-svg');
      svg.setAttribute('aria-hidden', 'true');
      const wA = Math.round((a / 5) * 120), wB = Math.round((b / 5) * 120);
      svg.innerHTML =
        `<rect x="0" y="1" width="120" height="4" rx="2" fill="#e6e5dc"/>`
        + `<rect x="0" y="1" width="${wA}" height="4" rx="2" fill="#b4baab"/>`
        + `<rect x="0" y="8" width="120" height="5" rx="2.5" fill="#e6e5dc"/>`
        + `<rect x="0" y="8" width="${wB}" height="5" rx="2.5" fill="${d < 0 ? '#c27d38' : '#385b43'}"/>`;
      cell.append(head, svg);
      diffs.append(cell);
    }
    host.append(diffs);
  }
}

function renderLatteStats() {
  const host = $('latte-stats');
  if (!host) return;
  const reviewed = latteList.filter(a => a.ai_status === 'ready' && a.critique);
  if (reviewed.length < 2) {
    host.hidden = true;
    host.replaceChildren();
    buildLatteComparePanel();
    return;
  }
  host.hidden = false;
  host.replaceChildren();

  const dimMeta = latteActiveDim ? LATTE_SCORE_LABELS.find(([k]) => k === latteActiveDim) : null;
  const latestScore = reviewed[0].critique.overall_score;
  const prevScore = reviewed[1].critique.overall_score;
  const delta = latestScore - prevScore;
  const trendBox = element('div', 'latte-trend-box');
  const head = element('div', 'latte-trend-head');
  const headLeft = element('div', 'ai-title');
  headLeft.append(
    element('span', 'eyebrow', dimMeta ? `近 ${Math.min(reviewed.length, 10)} 杯 · ${dimMeta[1]}分项` : `近 ${Math.min(reviewed.length, 10)} 杯进步曲线`),
    element('span', 'latte-delta' + (delta < 0 ? ' down' : ''), delta === 0 ? `最新 ${latestScore} 分` : `最新 ${latestScore} 分 (${delta > 0 ? '+' : ''}${delta})`),
  );
  const cmpBtn = element('button', 'quiet-btn copy-btn' + (latteCompareOpen ? ' active-cmp' : ''), latteCompareOpen ? '收起对比' : '前后对比');
  cmpBtn.type = 'button';
  cmpBtn.addEventListener('click', () => {
    latteCompareOpen = !latteCompareOpen;
    markLatteDirty();
    renderLatteWall(true);
  });
  head.append(headLeft, cmpBtn);
  trendBox.append(head, buildLatteSparkline(reviewed));

  const avgBox = element('div', 'latte-avg-rings');
  for (const [key, lbl] of LATTE_SCORE_LABELS) {
    const vals = reviewed.slice(0, 6).map(a => Number(a.critique?.scores?.[key] || 0)).filter(Boolean);
    const avg = vals.length ? Number((vals.reduce((s, v) => s + v, 0) / vals.length).toFixed(1)) : 0;
    const active = latteActiveDim === key;
    const btn = element('button', 'ring-btn latte-dim-btn' + (active ? ' active' : ''));
    btn.type = 'button';
    btn.setAttribute('aria-pressed', String(active));
    btn.title = active ? `点击恢复总分曲线` : `聚焦「${lbl}」走势与照片墙标注`;
    btn.append(buildScoreRingSvg(lbl, avg, 5));
    btn.addEventListener('click', () => {
      latteActiveDim = latteActiveDim === key ? null : key;
      markLatteDirty();
      renderLatteWall(true);
    });
    avgBox.append(btn);
  }
  host.append(trendBox, avgBox);
  buildLatteComparePanel();
}

function computeLatteSig() {
  return `${latteAiEnabled ? 1 : 0}|${latteCompareOpen ? 1 : 0}|${latteCompareMode}|${latteActiveDim || ''}|` + latteList.map(a =>
    `${a.id}:${a.updated_ms}:${a.ai_status}:${a.liked ? 1 : 0}:${a.pattern || ''}:${a.note || ''}:${a.image_thumb_url || ''}:${a.critique?.overall_score || 0}`
  ).join(';');
}

function upsertLatteLocal(item) {
  if (!item || !item.id) return;
  if (item._versions) applyReturnedVersions(item._versions);
  const idx = latteList.findIndex(x => x.id === item.id);
  if (idx >= 0) latteList[idx] = {...latteList[idx], ...item};
  else latteList = [item, ...latteList];
  if (lastStatus?.stats) lastStatus.stats.latte = latteList.length;
  if ($('latte-count')) $('latte-count').textContent = String(latteList.length);
  markLatteDirty();
}

function buildLatteCritiqueBody(a) {
  const wrap = element('div', 'latte-critique');
  if (a.ai_status === 'pending') {
    const p = element('div', 'ai-pending');
    p.append(element('span', 'ai-spinner'), element('span', '', 'Leon 正在细查奶泡绵密度、对比度与收尾手法...'));
    wrap.append(p);
    return wrap;
  }
  if (a.ai_status === 'error') {
    wrap.append(element('p', 'muted-sm', '点评暂未就绪'));
    return wrap;
  }
  const c = a.critique;
  if (!c) {
    if (latteAiEnabled) {
      const btn = element('button', 'primary ai-trigger owner-only', '请 Leon 点评');
      btn.type = 'button';
      btn.addEventListener('click', () => triggerLatteReview(a));
      wrap.append(btn);
    }
    return wrap;
  }

  const rings = element('div', 'latte-rings');
  for (const [k, lbl] of LATTE_SCORE_LABELS) {
    rings.append(buildScoreRingSvg(lbl, c.scores?.[k] ?? 3, 5));
  }
  wrap.append(rings);

  if (c.verdict) wrap.append(element('p', 'latte-verdict', c.verdict));

  if (c.issues?.length) {
    const issueBox = element('div', 'latte-issues');
    issueBox.append(element('span', 'latte-box-label warn', '先改这几处硬伤'));
    const ul = document.createElement('ul');
    for (const line of c.issues) ul.append(element('li', '', line));
    issueBox.append(ul);
    wrap.append(issueBox);
  }

  const nd = c.next_drill || {};
  if (nd.focus || nd.milk_tip || nd.pour_tip) {
    const drill = element('div', 'latte-drill');
    const left = element('div', 'latte-drill-text');
    left.append(element('span', 'latte-box-label', '下杯只练这一步'));
    if (nd.focus) left.append(element('p', 'latte-drill-focus', nd.focus));
    if (nd.milk_tip) {
      const p = element('p', 'latte-drill-tip');
      p.append(element('strong', '', '打奶与融合：'), document.createTextNode(nd.milk_tip));
      left.append(p);
    }
    if (nd.pour_tip) {
      const p = element('p', 'latte-drill-tip');
      p.append(element('strong', '', '注入与收尾：'), document.createTextNode(nd.pour_tip));
      left.append(p);
    }
    drill.append(left);
    wrap.append(drill);
  }
  if (typeof buildLatteMotionCoach === 'function') {
    wrap.append(buildLatteMotionCoach(c));
  }
  if (c.strength) {
    wrap.append(element('p', 'latte-strength', `做对的地方：${c.strength}`));
  }
  return wrap;
}

function closeLatteDetailSheet() {
  const bd = $('latte-detail-backdrop');
  if (!bd) return;
  bd.hidden = true;
  bd.setAttribute('aria-hidden', 'true');
  openLatteDetailId = null;
}

function openLatteDetailSheet(a) {
  const bd = $('latte-detail-backdrop'), body = $('latte-detail-body'), title = $('latte-detail-title');
  if (!bd || !body) return;
  const preserveScroll = openLatteDetailId === a.id && !bd.hidden;
  const prevTop = preserveScroll ? body.scrollTop : 0;
  openLatteDetailId = a.id;
  if (title) title.textContent = a.title || a.critique?.detected_pattern || a.pattern || '拉花详情';
  body.replaceChildren(buildLatteCard(a, true, true));
  bd.hidden = false;
  bd.setAttribute('aria-hidden', 'false');
  body.scrollTop = prevTop;
}

function buildLatteCard(a, isFeatured, inModal = false) {
  const card = element('article', (inModal ? 'latte-card modal-card' : ('stage-card latte-card' + (isFeatured ? ' featured' : ''))));
  const media = element('div', 'latte-media');
  const img = element('img', 'latte-photo');
  img.src = a.image_thumb_url || a.image_url;
  img.alt = a.title || a.pattern || '拉花作品';
  img.loading = isFeatured ? 'eager' : 'lazy';
  img.decoding = 'async';
  img.addEventListener('click', () => openPairLightbox({
    url: a.image_url || a.image_thumb_url,
    caption: [a.pattern || a.critique?.detected_pattern, a.critique?.verdict || a.note].filter(Boolean).join(' · ') || '拉花作品',
  }, false));
  media.append(img);

  if (a.critique?.overall_score != null) {
    const sc = Number(a.critique.overall_score);
    const pill = element('span', 'latte-score-badge' + (sc < 68 ? ' warn' : ''), `${sc} 分`);
    media.append(pill);
  } else if (a.ai_status === 'pending') {
    media.append(element('span', 'latte-score-badge pending', '点评中'));
  }

  const head = element('div', 'latte-head');
  const titleWrap = element('div', 'latte-title-wrap');
  const pat = a.critique?.detected_pattern || a.pattern || '拉花练习';
  const topLine = element('div', 'latte-title-line');
  topLine.append(element('h3', 'latte-title', a.title || pat));
  if (a.title && pat && a.title !== pat) topLine.append(element('span', 'taste-pill', pat));
  titleWrap.append(topLine, element('span', 'status', `${a.author || '咖友'} · ${date(a.created_ms)}`));

  const acts = element('div', 'latte-card-actions');
  if (latteList.length >= 2) {
    const cmpCardBtn = element('button', 'quiet-btn copy-btn latte-cmp-quick', '对比');
    cmpCardBtn.type = 'button';
    cmpCardBtn.title = '与最新一杯对比';
    cmpCardBtn.addEventListener('click', () => openLatteCompareWith(a));
    acts.append(cmpCardBtn);
  }
  const likeBtn = element('button', 'icon-btn latte-act-btn like');
  likeBtn.type = 'button';
  likeBtn.setAttribute('aria-pressed', String(Boolean(a.liked)));
  likeBtn.setAttribute('aria-label', a.liked ? '取消收藏' : '收藏这杯拉花');
  likeBtn.title = a.liked ? '已收藏' : '收藏这杯拉花';
  likeBtn.append(svgIcon('heart', Boolean(a.liked)));
  likeBtn.addEventListener('click', () => toggleLatteLike(a));
  acts.append(likeBtn);

  if (latteAiEnabled && a.ai_status !== 'pending') {
    const reBtn = element('button', 'icon-btn latte-act-btn owner-only');
    reBtn.type = 'button';
    reBtn.setAttribute('aria-label', '重新点评');
    reBtn.title = '请 Leon 重新点评';
    reBtn.append(tinyIcon('refresh'));
    reBtn.addEventListener('click', () => triggerLatteReview(a));
    acts.append(reBtn);
  }
  if (a.is_mine || a.author === guestInfo.name || a.author === guestName || (typeof currentSpace !== 'undefined' && currentSpace?.is_owner)) {
    const delBtn = element('button', 'icon-btn latte-act-btn danger owner-only admin-only');
    delBtn.type = 'button';
    delBtn.setAttribute('aria-label', '删除拉花作品');
    delBtn.title = '删除';
    delBtn.append(svgIcon('trash', false));
    delBtn.addEventListener('click', () => deleteLatteItem(a));
    acts.append(delBtn);
  }
  head.append(titleWrap, acts);

  const info = element('div', 'latte-info');
  info.append(head);
  if (a.note) info.append(element('p', 'latte-user-note', a.note));
  info.append(buildLatteCritiqueBody(a));
  card.append(media, info);
  return card;
}

function buildLatteTile(a) {
  const dimMeta = latteActiveDim ? LATTE_SCORE_LABELS.find(([k]) => k === latteActiveDim) : null;
  const dimScore = dimMeta ? Number(a.critique?.scores?.[dimMeta[0]] || 0) : null;
  const tile = element('button', 'latte-tile' + (dimMeta && !dimScore ? ' dim-muted' : ''));
  tile.type = 'button';
  const pat = a.critique?.detected_pattern || a.pattern || '拉花练习';
  tile.setAttribute('aria-label', `查看 ${pat} 详情`);
  const media = element('div', 'latte-tile-media');
  const img = element('img', 'latte-photo');
  img.src = a.image_thumb_url || a.image_url;
  img.alt = pat;
  img.loading = 'lazy';
  img.decoding = 'async';
  media.append(img);
  if (dimMeta && dimScore) {
    media.append(element('span', 'latte-score-badge' + (dimScore <= 2 ? ' warn' : ''), `${dimMeta[1]} ${dimScore}/5`));
  } else if (a.critique?.overall_score != null) {
    const sc = Number(a.critique.overall_score);
    media.append(element('span', 'latte-score-badge' + (sc < 68 ? ' warn' : ''), `${sc} 分`));
  } else if (a.ai_status === 'pending') {
    media.append(element('span', 'latte-score-badge pending', '点评中'));
  }
  if (a.liked) {
    const h = element('span', 'latte-tile-heart');
    h.append(svgIcon('heart', true));
    media.append(h);
  }
  const foot = element('div', 'latte-tile-foot');
  foot.append(element('strong', '', a.title || pat), element('span', '', date(a.created_ms).slice(0, 5)));
  tile.append(media, foot);
  tile.addEventListener('click', () => openLatteDetailSheet(a));
  return tile;
}

function renderLatteWall(force = false) {
  const feat = $('latte-featured');
  const grid = $('latte-grid');
  const head = $('latte-wall-head');
  const empty = $('latte-empty');
  if (!grid || !empty) return;
  if ($('latte-count')) $('latte-count').textContent = String(latteList.length);
  empty.hidden = latteList.length > 0;
  if ($('latte-toolbar')) $('latte-toolbar').hidden = latteList.length === 0;
  if ($('latte-upload-btn')) $('latte-upload-btn').hidden = latteList.length === 0;
  renderLatteStats();
  const sig = computeLatteSig();
  if (!force && sig === lastLatteSig) return;
  lastLatteSig = sig;
  if (feat) {
    feat.replaceChildren();
    if (latteList.length) feat.append(buildLatteCard(latteList[0], true, false));
  }
  const rest = latteList.slice(1);
  if (head) {
    head.hidden = rest.length === 0;
    const oldChip = head.querySelector('.latte-wall-filter');
    if (oldChip) oldChip.remove();
    if (latteActiveDim && rest.length) {
      const dm = LATTE_SCORE_LABELS.find(([k]) => k === latteActiveDim);
      if (dm) {
        const clr = element('button', 'latte-wall-filter', `${dm[1]} · 清除 ×`);
        clr.type = 'button';
        clr.addEventListener('click', () => {
          latteActiveDim = null;
          markLatteDirty();
          renderLatteWall(true);
        });
        head.append(clr);
      }
    }
  }
  const frag = document.createDocumentFragment();
  for (const a of rest) frag.append(buildLatteTile(a));
  grid.replaceChildren(frag);
  if (openLatteDetailId) {
    const fresh = latteList.find(x => x.id === openLatteDetailId);
    if (fresh) openLatteDetailSheet(fresh);
    else closeLatteDetailSheet();
  }
}

async function toggleLatteLike(item) {
  const prev = Boolean(item.liked);
  item.liked = !prev;
  markLatteDirty();
  renderLatteWall(true);
  beginMutation();
  try {
    const saved = await api(`/api/latte/${item.id}`, {liked: item.liked});
    upsertLatteLocal(saved);
    renderLatteWall(true);
    persistCurrentSnapshot();
  } catch (err) {
    item.liked = prev;
    markLatteDirty();
    renderLatteWall(true);
    toast(err.message);
  } finally {
    endMutation();
  }
}

async function triggerLatteReview(item) {
  const prev = item.ai_status;
  item.ai_status = 'pending';
  markLatteDirty();
  renderLatteWall(true);
  toast('Leon 正在重新细查这杯拉花...');
  abortActivePoll();
  try {
    const saved = await api(`/api/latte/${item.id}/review`, {});
    upsertLatteLocal(saved);
    pollDelayMs = 1200;
    renderLatteWall(true);
    persistCurrentSnapshot();
    schedulePoll(350);
  } catch (err) {
    item.ai_status = prev;
    markLatteDirty();
    renderLatteWall(true);
    toast(err.message);
  }
}

async function deleteLatteItem(item) {
  if (!confirm('确定从拉花照片墙删除这张作品吗？')) return;
  const prev = [...latteList];
  latteList = latteList.filter(x => x.id !== item.id);
  markLatteDirty();
  renderLatteWall(true);
  toast('已删除拉花作品');
  beginMutation();
  try {
    const res = await api(`/api/latte/${item.id}/delete`, {});
    if (res?._versions) applyReturnedVersions(res._versions);
    if (lastStatus?.stats) lastStatus.stats.latte = latteList.length;
    persistCurrentSnapshot();
  } catch (err) {
    latteList = prev;
    markLatteDirty();
    renderLatteWall(true);
    toast(err.message);
  } finally {
    endMutation();
  }
}

function closeLatteSheet() {
  const bd = $('latte-sheet-backdrop');
  if (!bd) return;
  bd.hidden = true;
  bd.setAttribute('aria-hidden', 'true');
  pendingLattePhoto = null;
  if ($('latte-file')) $('latte-file').value = '';
  if ($('latte-note-input')) $('latte-note-input').value = '';
  const img = $('latte-preview-img');
  if (img) {
    img.hidden = true;
    const prevSrc = img.getAttribute('src');
    if (prevSrc && prevSrc.startsWith('blob:')) URL.revokeObjectURL(prevSrc);
    img.removeAttribute('src');
  }
  if ($('latte-pick-placeholder')) $('latte-pick-placeholder').hidden = false;
  if ($('latte-submit-btn')) { $('latte-submit-btn').disabled = true; $('latte-submit-btn').textContent = '先选照片'; }
}

function openLatteSheet() {
  const bd = $('latte-sheet-backdrop');
  if (!bd) return;
  selectedLattePattern = '';
  const chips = $('latte-pattern-chips');
  if (chips && !chips.childElementCount) {
    for (const p of LATTE_PATTERNS) {
      const b = element('button', 'latte-chip', p);
      b.type = 'button';
      b.setAttribute('aria-pressed', 'false');
      b.addEventListener('click', () => {
        selectedLattePattern = selectedLattePattern === p ? '' : p;
        chips.querySelectorAll('.latte-chip').forEach(el => {
          const on = el.textContent === selectedLattePattern;
          el.classList.toggle('active', on);
          el.setAttribute('aria-pressed', String(on));
        });
      });
      chips.append(b);
    }
  } else if (chips) {
    chips.querySelectorAll('.latte-chip').forEach(el => {
      el.classList.remove('active');
      el.setAttribute('aria-pressed', 'false');
    });
  }
  bd.hidden = false;
  bd.setAttribute('aria-hidden', 'false');
}

function initLatteEvents() {
  $('latte-upload-btn')?.addEventListener('click', openLatteSheet);
  $('latte-empty-btn')?.addEventListener('click', openLatteSheet);
  $('latte-sheet-close')?.addEventListener('click', closeLatteSheet);
  $('latte-sheet-backdrop')?.addEventListener('click', ev => {
    if (ev.target === $('latte-sheet-backdrop')) closeLatteSheet();
  });
  $('latte-detail-close')?.addEventListener('click', closeLatteDetailSheet);
  $('latte-detail-backdrop')?.addEventListener('click', ev => {
    if (ev.target === $('latte-detail-backdrop')) closeLatteDetailSheet();
  });
  $('latte-pick-box')?.addEventListener('click', () => {
    if ($('latte-file')) { $('latte-file').value = ''; $('latte-file').click(); }
  });
  $('latte-file')?.addEventListener('change', async () => {
    const file = $('latte-file').files[0];
    if (!file) return;
    const btn = $('latte-submit-btn');
    if (btn) { btn.disabled = true; btn.textContent = '压缩中...'; }
    try {
      pendingLattePhoto = await compressImage(file);
      if ($('latte-preview-img')) {
        $('latte-preview-img').src = pendingLattePhoto;
        $('latte-preview-img').hidden = false;
      }
      if ($('latte-pick-placeholder')) $('latte-pick-placeholder').hidden = true;
      if (btn) { btn.disabled = false; btn.textContent = latteAiEnabled ? '上传点评' : '发布'; }
    } catch (err) {
      pendingLattePhoto = null;
      if (btn) { btn.disabled = true; btn.textContent = '先选照片'; }
      toast(err.message);
    }
  });
  $('latte-upload-form')?.addEventListener('submit', async ev => {
    ev.preventDefault();
    if (!pendingLattePhoto) { toast('先拍一张或选择拉花照片'); return; }
    const btn = $('latte-submit-btn');
    const note = ($('latte-note-input')?.value || '').trim();
    const pattern = selectedLattePattern;
    const photo = pendingLattePhoto;
    if (btn) { btn.disabled = true; btn.textContent = '上传中...'; }
    abortActivePoll();
    beginMutation();
    try {
      const saved = await api('/api/latte', {
        image_data: photo,
        pattern,
        note,
        author: guestInfo.custom ? guestInfo.name : '',
      });
      upsertLatteLocal(saved);
      closeLatteSheet();
      pollDelayMs = 1200;
      renderLatteWall(true);
      persistCurrentSnapshot();
      toast(saved.ai_status === 'pending' ? '已上传，Leon 正在逐项看图点评...' : '已收录到拉花照片墙');
    } catch (err) {
      toast(err.message);
      if (btn) { btn.disabled = false; btn.textContent = '重试上传'; }
    } finally {
      endMutation(350);
    }
  });
}

if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', initLatteEvents, {once: true});
else initLatteEvents();
