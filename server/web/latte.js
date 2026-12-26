'use strict';
let latteList = [];
let lastLatteSig = '';
let pendingLattePhoto = null;
let selectedLattePattern = '';
let latteAiEnabled = false;
let latteCompareOpen = false;
let latteCompareLeftId = null;
let latteCompareRightId = null;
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

function buildLattePourGuideSvg(guideType) {
  const g = guideType || 'base';
  const svg = document.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('viewBox', '0 0 112 124');
  svg.setAttribute('class', 'latte-guide-svg');
  svg.setAttribute('role', 'img');
  const guideNames = {
    heart: '爱心倾倒与收尾示意图',
    tulip: '郁金香逐层推压示意图',
    rosetta: '树叶摆动与回拉示意图',
    swan: '天鹅S型颈部走线示意图',
    base: '融合起白与收尾示意图',
  };
  svg.setAttribute('aria-label', guideNames[g] || '拉花手法示意图');

  const baseCup =
    `<defs><marker id="latte-arr-${g}" viewBox="0 0 8 8" refX="6" refY="4" markerWidth="5.8" markerHeight="5.8" orient="auto-start-reverse">`
    + `<path d="M1 1.5L6.5 4L1 6.5" fill="none" stroke="#2f6642" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"/></marker>`
    + `<marker id="latte-cut-${g}" viewBox="0 0 8 8" refX="6" refY="4" markerWidth="5.8" markerHeight="5.8" orient="auto-start-reverse">`
    + `<path d="M1 1.5L6.5 4L1 6.5" fill="none" stroke="#c27d38" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"/></marker></defs>`
    + `<path d="M96 44c7 0 9 4 9 8s-2 8-9 8" fill="none" stroke="#c2c7b8" stroke-width="3.2" stroke-linecap="round"/>`
    + `<circle cx="53" cy="52" r="43" fill="#fffef9" stroke="#c2c7b8" stroke-width="2.2"/>`
    + `<circle cx="53" cy="52" r="37.5" fill="#9c724d" opacity="0.25" stroke="#b38d68" stroke-width="1"/>`
    + `<circle cx="53" cy="52" r="34" fill="none" stroke="#9c724d" stroke-width="0.9" stroke-dasharray="2.5 3" opacity="0.45"/>`;

  let body = '';
  let caption = '七分融合 · 贴面起白';
  if (g === 'heart') {
    caption = '中心稳推 · 抬高拉断';
    body =
      `<path d="M53 74 C35 62 27 50 31 39 C35 30 47 31 53 40 C59 31 71 30 75 39 C79 50 71 62 53 74Z" fill="#fffef9" opacity="0.92" stroke="#d5d0c3" stroke-width="1.2"/>`
      + `<circle cx="53" cy="50" r="5" fill="#2f6642" opacity="0.22"/><circle cx="53" cy="50" r="2.8" fill="#2f6642"/>`
      + `<path d="M53 31 V75" fill="none" stroke="#c27d38" stroke-width="2.1" stroke-dasharray="3.2 2.5" marker-end="url(#latte-cut-${g})"/>`;
  } else if (g === 'tulip') {
    caption = '逐层轻推 · 细流收尾';
    body =
      `<path d="M35 42 Q53 60 71 42" fill="none" stroke="#fffef9" stroke-width="7.5" stroke-linecap="round" opacity="0.94"/>`
      + `<path d="M39 54 Q53 68 67 54" fill="none" stroke="#fffef9" stroke-width="6.5" stroke-linecap="round" opacity="0.94"/>`
      + `<circle cx="53" cy="66" r="6" fill="#fffef9" opacity="0.96"/>`
      + `<path d="M53 69 L53 41" fill="none" stroke="#2f6642" stroke-width="2.1" marker-end="url(#latte-arr-${g})"/>`
      + `<circle cx="53" cy="64" r="2.5" fill="#2f6642"/><circle cx="53" cy="53" r="2.5" fill="#2f6642"/>`
      + `<path d="M53 28 V78" fill="none" stroke="#c27d38" stroke-width="1.9" stroke-dasharray="3.2 2.5" marker-end="url(#latte-cut-${g})"/>`;
  } else if (g === 'rosetta') {
    caption = '均匀摆退 · 中轴提拉';
    body =
      `<path d="M53 72 C39 66 35 58 47 54 C63 50 65 43 45 39 C37 37 43 31 53 32" fill="none" stroke="#fffef9" stroke-width="5.2" stroke-linecap="round" opacity="0.92"/>`
      + `<path d="M53 62 C44 58 62 52 45 46 C61 41 46 36 53 31" fill="none" stroke="#2f6642" stroke-width="2" marker-end="url(#latte-arr-${g})"/>`
      + `<path d="M53 27 V78" fill="none" stroke="#c27d38" stroke-width="1.9" stroke-dasharray="3.2 2.5" marker-end="url(#latte-cut-${g})"/>`;
  } else if (g === 'swan') {
    caption = '翼底回拉 · 细流画颈';
    body =
      `<path d="M35 62 Q49 70 67 58" fill="none" stroke="#fffef9" stroke-width="6.5" stroke-linecap="round" opacity="0.92"/>`
      + `<path d="M39 52 Q51 58 63 48" fill="none" stroke="#fffef9" stroke-width="5" stroke-linecap="round" opacity="0.9"/>`
      + `<path d="M61 62 C55 50 45 42 52 32 C56 27 63 29 62 35" fill="none" stroke="#2f6642" stroke-width="2.2" stroke-linecap="round" marker-end="url(#latte-arr-${g})"/>`
      + `<circle cx="61" cy="32" r="2.8" fill="#c27d38"/>`;
  } else {
    body =
      `<path d="M37 52 A16 16 0 1 1 69 52 A16 16 0 1 1 37 52" fill="none" stroke="#2f6642" stroke-width="1.9" stroke-dasharray="4 3" marker-end="url(#latte-arr-${g})"/>`
      + `<circle cx="53" cy="52" r="7" fill="#fffef9" opacity="0.94" stroke="#2f6642" stroke-width="1.5"/>`
      + `<path d="M53 31 V75" fill="none" stroke="#c27d38" stroke-width="1.9" stroke-dasharray="3.2 2.5" marker-end="url(#latte-cut-${g})"/>`;
  }
  svg.innerHTML = baseCup + body + `<text x="56" y="116" text-anchor="middle" fill="#385b43" font-size="10" font-weight="600">${caption}</text>`;
  return svg;
}

function buildLatteSparkline(reviewed) {
  const pts = [...reviewed].reverse().slice(-10);
  const w = 360, h = 64, padX = 24, padTop = 18, padBot = 10;
  const scores = pts.map(a => Number(a.critique?.overall_score || 60));
  const lo = Math.max(30, Math.min(...scores) - 8);
  const hi = Math.min(100, Math.max(...scores) + 8);
  const span = Math.max(12, hi - lo);
  const x = i => pts.length === 1 ? w / 2 : padX + ((w - padX * 2) * i) / (pts.length - 1);
  const y = s => h - padBot - ((h - padTop - padBot) * (s - lo)) / span;
  let d = '', area = '';
  pts.forEach((p, i) => {
    const px = x(i).toFixed(1), py = y(scores[i]).toFixed(1);
    d += (i === 0 ? 'M' : 'L') + px + ' ' + py + ' ';
  });
  area = d + `L${x(pts.length - 1).toFixed(1)} ${(h - 4).toFixed(1)} L${x(0).toFixed(1)} ${(h - 4).toFixed(1)} Z`;
  const svg = document.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('viewBox', `0 0 ${w} ${h}`);
  svg.setAttribute('class', 'latte-spark-svg');
  svg.setAttribute('role', 'img');
  svg.setAttribute('aria-label', `最近 ${pts.length} 次拉花得分趋势`);
  let circles = '';
  pts.forEach((p, i) => {
    const isLast = i === pts.length - 1;
    const cx = x(i).toFixed(1), cy = y(scores[i]).toFixed(1);
    const ly = Math.max(11, y(scores[i]) - 7).toFixed(1);
    circles += `<circle cx="${cx}" cy="${cy}" r="${isLast ? 4 : 2.8}" fill="${isLast ? '#385b43' : '#fffef9'}" stroke="#385b43" stroke-width="1.9"/>`;
    if (isLast || i === 0 || pts.length <= 6) {
      circles += `<text x="${cx}" y="${ly}" text-anchor="middle" fill="${isLast ? '#385b43' : '#72756a'}" font-family="Georgia,serif" font-size="10.5" font-weight="${isLast ? '700' : '500'}">${scores[i]}</text>`;
    }
  });
  svg.innerHTML =
    `<defs><linearGradient id="latte-sp-g" x1="0" y1="0" x2="0" y2="1"><stop offset="0%" stop-color="#385b43" stop-opacity="0.22"/><stop offset="100%" stop-color="#385b43" stop-opacity="0.01"/></linearGradient></defs>`
    + `<line x1="${padX}" y1="${h - padBot}" x2="${w - padX}" y2="${h - padBot}" stroke="#e3e5db" stroke-dasharray="3 4"/>`
    + `<path d="${area}" fill="url(#latte-sp-g)"/>`
    + `<path d="${d}" fill="none" stroke="#385b43" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"/>`
    + circles;
  return svg;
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

  const bar = element('div', 'section-bar');
  const titleWrap = element('div', 'ai-title');
  titleWrap.append(element('h3', '', '前后两杯对比'));
  if (left.critique?.overall_score != null && right.critique?.overall_score != null) {
    const diff = right.critique.overall_score - left.critique.overall_score;
    const tag = element('span', 'latte-delta' + (diff < 0 ? ' down' : ''),
      `${left.critique.overall_score} → ${right.critique.overall_score} 分 (${diff > 0 ? '+' : ''}${diff})`);
    titleWrap.append(tag);
  }
  bar.append(titleWrap);
  host.append(bar);

  const cols = element('div', 'latte-compare-cols');
  for (const [side, picked, otherId] of [['较早一杯', left, right.id], ['对照杯', right, left.id]]) {
    const col = element('div', 'latte-compare-col');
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

  const latestScore = reviewed[0].critique.overall_score;
  const prevScore = reviewed[1].critique.overall_score;
  const delta = latestScore - prevScore;
  const trendBox = element('div', 'latte-trend-box');
  const head = element('div', 'latte-trend-head');
  const headLeft = element('div', 'ai-title');
  headLeft.append(
    element('span', 'eyebrow', `近 ${Math.min(reviewed.length, 10)} 杯进步曲线`),
    element('span', 'latte-delta' + (delta < 0 ? ' down' : ''), delta === 0 ? `最新 ${latestScore} 分` : `最新 ${latestScore} 分 (${delta > 0 ? '+' : ''}${delta})`),
  );
  const cmpBtn = element('button', 'quiet-btn copy-btn' + (latteCompareOpen ? ' active-cmp' : ''), latteCompareOpen ? '收起对比' : '对比前后两杯');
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
    avgBox.append(buildScoreRingSvg(lbl, avg, 5));
  }
  host.append(trendBox, avgBox);
  buildLatteComparePanel();
}

function computeLatteSig() {
  return `${latteAiEnabled ? 1 : 0}|${latteCompareOpen ? 1 : 0}|` + latteList.map(a =>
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
    wrap.append(element('p', 'ai-error', '点评暂时失败：' + (a.ai_error || '请点重试')));
    return wrap;
  }
  const c = a.critique;
  if (!c) {
    if (latteAiEnabled) {
      const btn = element('button', 'primary ai-trigger owner-only', '请 Leon 点评这杯拉花');
      btn.type = 'button';
      btn.addEventListener('click', () => triggerLatteReview(a));
      wrap.append(btn);
    } else {
      wrap.append(element('p', 'muted-sm', '已收录到拉花照片墙。'));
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
    drill.append(left, buildLattePourGuideSvg(nd.pattern_guide));
    wrap.append(drill);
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
  openLatteDetailId = a.id;
  if (title) title.textContent = a.title || a.critique?.detected_pattern || a.pattern || '拉花详情';
  body.replaceChildren(buildLatteCard(a, true, true));
  bd.hidden = false;
  bd.setAttribute('aria-hidden', 'false');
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
  if (a.is_mine || a.author === guestInfo.name || a.author === guestName) {
    const delBtn = element('button', 'icon-btn latte-act-btn danger owner-only');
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
  const tile = element('button', 'latte-tile');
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
  if (a.critique?.overall_score != null) {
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
  renderLatteStats();
  const sig = computeLatteSig();
  if (!force && sig === lastLatteSig) return;
  lastLatteSig = sig;
  if (feat) {
    feat.replaceChildren();
    if (latteList.length) feat.append(buildLatteCard(latteList[0], true, false));
  }
  const rest = latteList.slice(1);
  if (head) head.hidden = rest.length === 0;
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
  if ($('latte-preview-img')) { $('latte-preview-img').hidden = true; $('latte-preview-img').src = ''; }
  if ($('latte-pick-placeholder')) $('latte-pick-placeholder').hidden = false;
  if ($('latte-submit-btn')) $('latte-submit-btn').disabled = true;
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
    if (btn) { btn.disabled = true; btn.textContent = '压缩照片中...'; }
    try {
      pendingLattePhoto = await compressImage(file);
      if ($('latte-preview-img')) {
        $('latte-preview-img').src = pendingLattePhoto;
        $('latte-preview-img').hidden = false;
      }
      if ($('latte-pick-placeholder')) $('latte-pick-placeholder').hidden = true;
      if (btn) { btn.disabled = false; btn.textContent = latteAiEnabled ? '上传并请 Leon 点评' : '发布到拉花照片墙'; }
    } catch (err) {
      pendingLattePhoto = null;
      if (btn) { btn.disabled = true; btn.textContent = '先选择拉花照片'; }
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
