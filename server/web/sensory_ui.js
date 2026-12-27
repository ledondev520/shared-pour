'use strict';

const SENSORY_AXES = [
  {key: 'aroma', label: '香气', short: '香'},
  {key: 'acidity', label: '酸质', short: '酸'},
  {key: 'sweetness', label: '甜感', short: '甜'},
  {key: 'body', label: '醇厚', short: '醇'},
  {key: 'aftertaste', label: '余韵', short: '韵'},
];

const SENSORY_COLORS = [
  {key: 'yellow', short: '黄', tag: '黄 · 柑橘', hex: '#E3B43E', fruits: ['柠檬', '西柚', '青柠', '菠萝', '百香果', '白桃']},
  {key: 'orange', short: '橙', tag: '橙 · 核果', hex: '#DF7A35', fruits: ['甜橙', '柑橘', '杏桃', '水蜜桃', '芒果', '哈密瓜']},
  {key: 'red', short: '红', tag: '红 · 浆果', hex: '#C94646', fruits: ['草莓', '树莓', '红樱桃', '蔓越莓', '红苹果', '石榴']},
  {key: 'purple', short: '紫', tag: '紫 · 熟果', hex: '#7A4E94', fruits: ['蓝莓', '黑莓', '黑加仑', '葡萄', '李子', '紫罗兰']},
  {key: 'green', short: '绿', tag: '绿 · 花茶', hex: '#6F9A66', fruits: ['茉莉花', '白花', '绿茶', '白茶', '佛手柑', '青苹果']},
  {key: 'brown', short: '棕', tag: '棕 · 焦糖', hex: '#7B4E34', fruits: ['蜂蜜', '焦糖', '黑巧克力', '烤坚果', '红糖', '烤杏仁']},
];
const SENSORY_COLOR_MAP = Object.fromEntries(SENSORY_COLORS.map(c => [c.key, c]));

const RADAR_LAYER_PALETTE = [
  '#385b43', '#df7a35', '#7a4e94', '#c94646',
  '#2e7d8c', '#c7921e', '#8b5a3c', '#5b6ec4',
];

function _resolveLayerColors(layers, fallbackHex = '#385b43') {
  const used = new Set();
  return (layers || []).map((layer, idx) => {
    const pref = layer && layer.color_key && SENSORY_COLOR_MAP[layer.color_key]
      ? SENSORY_COLOR_MAP[layer.color_key].hex
      : (idx === 0 ? fallbackHex : '');
    let chosen = '';
    if (pref && !used.has(pref.toLowerCase())) {
      chosen = pref;
    } else {
      for (const c of RADAR_LAYER_PALETTE) {
        if (!used.has(c.toLowerCase())) { chosen = c; break; }
      }
      if (!chosen) chosen = RADAR_LAYER_PALETTE[idx % RADAR_LAYER_PALETTE.length];
    }
    used.add(chosen.toLowerCase());
    return chosen;
  });
}

function _radarSig(r) {
  return SENSORY_AXES.map(a => (r && Number(r[a.key]) > 0 ? Number(r[a.key]).toFixed(1) : '0')).join(',');
}

function _legendDotSvg(hex, dashed = false) {
  const s = _svgEl('svg', {class: 'radar-legend-dot', viewBox: '0 0 10 10', width: '9', height: '9', 'aria-hidden': 'true'});
  if (dashed) {
    s.append(_svgEl('circle', {cx: '5', cy: '5', r: '3.6', fill: hex, 'fill-opacity': '0.35', stroke: hex, 'stroke-width': '1.6', 'stroke-dasharray': '2.4 1.5'}));
  } else {
    s.append(_svgEl('circle', {cx: '5', cy: '5', r: '4', fill: hex}));
  }
  return s;
}

const _sensDraft = {radar: {}, colors: [], notes: [], activeColor: ''};

function _svgEl(tag, attrs = {}) {
  const el = document.createElementNS('http://www.w3.org/2000/svg', tag);
  for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, String(v));
  return el;
}

function _radarPt(cx, cy, r, idx) {
  const ang = -Math.PI / 2 + (idx * 2 * Math.PI) / 5;
  return [cx + r * Math.cos(ang), cy + r * Math.sin(ang)];
}

function buildSensoryRadarSvg(radar, opts = {}) {
  const compact = Boolean(opts.compact);
  const w = compact ? 182 : 208;
  const h = compact ? 156 : 176;
  const cx = w / 2;
  const cy = compact ? 80 : 90;
  const maxR = compact ? 44 : 52;
  const accent = opts.accentHex || '#385b43';
  const rawLayers = Array.isArray(opts.layers)
    ? opts.layers.filter(l => l && l.radar && SENSORY_AXES.some(a => Number(l.radar[a.key]) > 0))
    : [];
  const multi = rawLayers.length >= 2;
  const focusIdx = (typeof opts.focusIdx === 'number' && opts.focusIdx >= 0 && opts.focusIdx < rawLayers.length)
    ? opts.focusIdx
    : null;
  const layerColors = Array.isArray(opts.layerColors) && opts.layerColors.length === rawLayers.length
    ? opts.layerColors
    : _resolveLayerColors(rawLayers, accent);

  const svg = _svgEl('svg', {
    class: compact ? 'radar-svg compact' : 'radar-svg',
    viewBox: `0 0 ${w} ${h}`,
    role: 'img',
    'aria-label': multi ? `多人叠加五维风味雷达图（${rawLayers.length}人）` : '咖啡五维风味雷达图',
  });

  // Concentric pentagon guide webs (levels 1..5)
  for (let lv = 1; lv <= 5; lv++) {
    const r = (maxR * lv) / 5;
    const pts = SENSORY_AXES.map((_, i) => _radarPt(cx, cy, r, i).map(n => n.toFixed(1)).join(',')).join(' ');
    svg.append(_svgEl('polygon', {
      points: pts,
      fill: lv === 5 ? '#faf8f2' : 'none',
      stroke: lv === 5 ? '#cfd4c6' : '#e4e5dc',
      'stroke-width': lv === 5 ? '1.1' : '0.8',
    }));
  }
  // Radial spokes
  for (let i = 0; i < 5; i++) {
    const [x2, y2] = _radarPt(cx, cy, maxR, i);
    svg.append(_svgEl('line', {
      x1: cx.toFixed(1), y1: cy.toFixed(1), x2: x2.toFixed(1), y2: y2.toFixed(1),
      stroke: '#dfe2d7', 'stroke-width': '0.9',
    }));
  }

  const drawLayerPoly = (rData, color, {fillOp, strokeOp, strokeW, dash, dotR, ringOnly, showDots}) => {
    const verts = SENSORY_AXES.map((a, i) => {
      const v = Math.max(0.25, Math.min(5, Number(rData[a.key]) || 0.25));
      return _radarPt(cx, cy, (maxR * v) / 5, i);
    });
    const polyAttrs = {
      points: verts.map(p => p.map(n => n.toFixed(1)).join(',')).join(' '),
      fill: fillOp > 0 ? color : 'none',
      stroke: color,
      'stroke-width': String(strokeW),
      'stroke-linejoin': 'round',
    };
    if (fillOp > 0) polyAttrs['fill-opacity'] = String(fillOp);
    if (strokeOp != null && strokeOp < 1) polyAttrs['stroke-opacity'] = String(strokeOp);
    if (dash) polyAttrs['stroke-dasharray'] = dash;
    svg.append(_svgEl('polygon', polyAttrs));

    if (showDots) {
      verts.forEach(([vx, vy], i) => {
        if (Number(rData[SENSORY_AXES[i].key]) > 0) {
          if (ringOnly) {
            svg.append(_svgEl('circle', {
              cx: vx.toFixed(1), cy: vy.toFixed(1), r: (dotR + 1.6).toFixed(1),
              fill: 'none', stroke: color, 'stroke-width': '1.4',
            }));
          } else {
            svg.append(_svgEl('circle', {
              cx: vx.toFixed(1), cy: vy.toFixed(1), r: dotR.toFixed(1),
              fill: color, stroke: '#fffef9', 'stroke-width': '1.1',
            }));
          }
        }
      });
    }
  };

  if (rawLayers.length > 0) {
    // Track identical profiles so overlapping identical polygons still visibly show both colors!
    const seenSigs = new Map();
    const order = rawLayers.map((_, i) => i);
    if (focusIdx != null) {
      order.sort((a, b) => (a === focusIdx ? 1 : (b === focusIdx ? -1 : a - b)));
    }
    const distinctSigs = new Set(rawLayers.map(l => _radarSig(l.radar)));
    for (const i of order) {
      const layer = rawLayers[i];
      const color = layerColors[i];
      const sig = _radarSig(layer.radar);
      const dupRank = seenSigs.get(sig) || 0;
      seenSigs.set(sig, dupRank + 1);

      if (focusIdx != null) {
        const isFocus = i === focusIdx;
        drawLayerPoly(layer.radar, color, {
          fillOp: isFocus ? 0.28 : 0.04,
          strokeOp: isFocus ? 1 : 0.28,
          strokeW: isFocus ? 2.3 : 1.15,
          dash: '',
          dotR: compact ? 3.0 : 3.4,
          ringOnly: false,
          showDots: isFocus,
        });
      } else {
        const isDup = multi && dupRank > 0;
        drawLayerPoly(layer.radar, color, {
          fillOp: multi ? (isDup ? 0.12 : 0.16) : 0.22,
          strokeOp: 0.94,
          strokeW: multi ? 1.9 : 2.0,
          dash: isDup ? '5 3.2' : '',
          dotR: compact ? 2.5 : 2.9,
          ringOnly: isDup,
          showDots: true,
        });
      }
    }
    // When multiple tasters have distinct shapes, draw a subtle consensus mean contour in overlay mode
    if (multi && focusIdx == null && distinctSigs.size >= 2 && radar && SENSORY_AXES.some(a => Number(radar[a.key]) > 0)) {
      drawLayerPoly(radar, '#292e25', {
        fillOp: 0,
        strokeOp: 0.36,
        strokeW: 1.1,
        dash: '2.5 2.5',
        dotR: 0,
        ringOnly: false,
        showDots: false,
      });
    }
  } else {
    // Fallback single data polygon (composer preview or legacy summary without layers)
    const hasAny = radar && SENSORY_AXES.some(a => Number(radar[a.key]) > 0);
    if (hasAny) {
      drawLayerPoly(radar, accent, {
        fillOp: 0.22, strokeOp: 1, strokeW: 2.0, dash: '',
        dotR: compact ? 2.6 : 3.1, ringOnly: false, showDots: true,
      });
    }
  }

  // Axis labels + numeric values (shows focused taster's scores when spotlighted, otherwise group mean)
  const displayRadar = focusIdx != null ? rawLayers[focusIdx].radar : radar;
  const lblR = maxR + (compact ? 17 : 20);
  SENSORY_AXES.forEach((a, i) => {
    const [lx, ly] = _radarPt(cx, cy, lblR, i);
    const val = displayRadar && Number(displayRadar[a.key]) > 0 ? Number(displayRadar[a.key]) : null;
    const anchor = i === 0 ? 'middle' : (i === 1 || i === 2 ? 'start' : 'end');
    const ox = i === 1 || i === 2 ? lx - 4 : (i === 3 || i === 4 ? lx + 4 : lx);
    const oy = i === 0 ? ly + 3 : (i === 2 || i === 3 ? ly + 6 : ly + 3);
    const t = _svgEl('text', {
      x: ox.toFixed(1), y: oy.toFixed(1),
      'text-anchor': anchor,
      class: 'radar-lbl',
    });
    t.textContent = val != null ? `${a.label}${Number.isInteger(val) ? val : val.toFixed(1)}` : a.label;
    svg.append(t);
  });
  return svg;
}

function getDraftSensory() {
  const radar = {};
  for (const a of SENSORY_AXES) {
    const v = Number(_sensDraft.radar[a.key]);
    if (v >= 1 && v <= 5) radar[a.key] = Math.round(v);
  }
  const hasRadar = Object.keys(radar).length > 0;
  if (!hasRadar && !_sensDraft.colors.length && !_sensDraft.notes.length) return null;
  const out = {};
  if (hasRadar) out.radar = radar;
  if (_sensDraft.colors.length) out.colors = [..._sensDraft.colors];
  if (_sensDraft.notes.length) out.notes = [..._sensDraft.notes];
  return out;
}

function restoreDraftSensory(prev) {
  _sensDraft.radar = prev && prev.radar ? {...prev.radar} : {};
  _sensDraft.colors = prev && prev.colors ? [...prev.colors] : [];
  _sensDraft.notes = prev && prev.notes ? [...prev.notes] : [];
  if (_sensDraft.colors.length) _sensDraft.activeColor = _sensDraft.colors[0];
  _renderSensoryComposer();
}

function resetSensoryComposer() {
  _sensDraft.radar = {};
  _sensDraft.colors = [];
  _sensDraft.notes = [];
  _sensDraft.activeColor = '';
  _renderSensoryComposer();
}

function _fruitColorKey(fruitName) {
  for (const c of SENSORY_COLORS) if (c.fruits.includes(fruitName)) return c.key;
  return 'orange';
}

function _toggleColorKey(key) {
  const idx = _sensDraft.colors.indexOf(key);
  if (idx >= 0) {
    _sensDraft.colors.splice(idx, 1);
    _sensDraft.activeColor = _sensDraft.colors[_sensDraft.colors.length - 1] || '';
  } else {
    _sensDraft.colors.push(key);
    _sensDraft.activeColor = key;
  }
  _renderSensoryComposer();
}

function _toggleFruitNote(name, colorKey) {
  const idx = _sensDraft.notes.indexOf(name);
  if (idx >= 0) {
    _sensDraft.notes.splice(idx, 1);
  } else {
    if (_sensDraft.notes.length >= 8) { toast('最多选 8 个风味词'); return; }
    _sensDraft.notes.push(name);
    if (colorKey && !_sensDraft.colors.includes(colorKey)) {
      _sensDraft.colors.push(colorKey);
    }
  }
  _renderSensoryComposer();
}

function _renderSensoryComposer() {
  const host = $('sensory-composer');
  if (!host) return;
  const hasAny = Boolean(getDraftSensory());
  const activeCol = _sensDraft.activeColor ? SENSORY_COLOR_MAP[_sensDraft.activeColor] : null;

  const head = element('div', 'sc-head');
  head.append(element('span', 'sc-title', '你喝到什么颜色？'));
  if (hasAny) {
    const clr = element('button', 'sc-clear-btn', '清空');
    clr.type = 'button';
    clr.addEventListener('click', resetSensoryComposer);
    head.append(clr);
  } else {
    head.append(element('span', 'sc-sub', '每人自由点选色系、果香与五维'));
  }

  // Step 1: 6 flavor color circles (each person freely selects any color(s) they perceive)
  const swRow = element('div', 'sc-swatch-row');
  for (const c of SENSORY_COLORS) {
    const picked = _sensDraft.colors.includes(c.key);
    const focused = _sensDraft.activeColor === c.key;
    const btn = element('button', `sc-swatch sc-${c.key}` + (picked ? ' picked' : '') + (focused ? ' focused' : ''));
    btn.type = 'button';
    btn.setAttribute('aria-pressed', String(picked));
    btn.title = c.tag;
    btn.append(element('span', 'sc-dot'), element('span', 'sc-swatch-lbl', c.short));
    btn.addEventListener('click', () => _toggleColorKey(c.key));
    swRow.append(btn);
  }

  // Matching fruits for active color (expands when a color is tapped)
  const fruitBox = element('div', 'sc-fruit-row');
  if (activeCol) {
    fruitBox.append(element('span', `sc-fruit-hint sc-${activeCol.key}`, activeCol.tag));
    for (const f of activeCol.fruits) {
      const on = _sensDraft.notes.includes(f);
      const fb = element('button', `sc-fruit-btn sc-${activeCol.key}` + (on ? ' picked' : ''), f);
      fb.type = 'button';
      fb.setAttribute('aria-pressed', String(on));
      fb.addEventListener('click', () => _toggleFruitNote(f, activeCol.key));
      fruitBox.append(fb);
    }
  } else {
    fruitBox.append(element('span', 'sc-sub', '点上面任意颜色，挑对应的水果风味（可多选）'));
  }

  // Selected fruit chips (when fruits span multiple colors)
  const pickedWrap = _sensDraft.notes.length ? element('div', 'sc-picked-row') : null;
  if (pickedWrap) {
    for (const f of _sensDraft.notes) {
      const ck = _fruitColorKey(f);
      const chip = element('button', `sc-picked-chip sc-${ck}`, `${f} ×`);
      chip.type = 'button';
      chip.addEventListener('click', () => _toggleFruitNote(f, ck));
      pickedWrap.append(chip);
    }
  }

  // Step 2: 5D radar dot-matrix + live preview radar
  const radarRow = element('div', 'sc-radar-row');
  const matrix = element('div', 'sc-matrix');
  for (const ax of SENSORY_AXES) {
    const row = element('div', 'sc-axis-row');
    row.append(element('span', 'sc-axis-lbl', ax.label));
    const dots = element('div', 'sc-dots');
    const curVal = Number(_sensDraft.radar[ax.key]) || 0;
    for (let n = 1; n <= 5; n++) {
      const db = element('button', 'sc-step' + (n <= curVal ? ' on' : '') + (n === curVal ? ' cur' : ''), String(n));
      db.type = 'button';
      db.setAttribute('aria-label', `${ax.label} ${n}分`);
      db.setAttribute('aria-pressed', String(n === curVal));
      db.addEventListener('click', () => {
        if (_sensDraft.radar[ax.key] === n) delete _sensDraft.radar[ax.key];
        else _sensDraft.radar[ax.key] = n;
        _renderSensoryComposer();
      });
      dots.append(db);
    }
    row.append(dots);
    matrix.append(row);
  }
  const leadColor = _sensDraft.colors.length ? SENSORY_COLOR_MAP[_sensDraft.colors[0]] : null;
  const previewWrap = element('div', 'sc-radar-preview');
  previewWrap.append(buildSensoryRadarSvg(_sensDraft.radar, {compact: true, accentHex: leadColor?.hex || '#385b43'}));
  radarRow.append(matrix, previewWrap);

  host.replaceChildren(head, swRow, fruitBox, ...(pickedWrap ? [pickedWrap] : []), radarRow);
}

function buildSensorySummaryBlock(summary, opts = {}) {
  if (!summary || (!summary.radar && !(summary.colors && summary.colors.length) && !(summary.notes && summary.notes.length))) {
    return null;
  }
  const compact = Boolean(opts.compact);
  const box = element('div', compact ? 'bean-sensory-box' : 'brew-sensory-box');
  const leadKey = summary.colors && summary.colors[0] ? summary.colors[0].key : '';
  const leadHex = (SENSORY_COLOR_MAP[leadKey] && SENSORY_COLOR_MAP[leadKey].hex) || '#385b43';
  const layers = Array.isArray(summary.layers)
    ? summary.layers.filter(l => l && l.radar && SENSORY_AXES.some(a => Number(l.radar[a.key]) > 0))
    : [];
  const multi = layers.length >= 2;
  const layerColors = _resolveLayerColors(layers, leadHex);

  let focusIdx = null;
  const rWrap = summary.radar ? element('div', 'sensory-radar-slot') : null;
  const statsEl = (summary.radar && !compact) ? element('div', 'sensory-axis-pills') : null;
  let legendBtns = [];
  let resetBtn = null;

  const paintStats = () => {
    if (!statsEl) return;
    const r = focusIdx != null ? layers[focusIdx].radar : summary.radar;
    statsEl.replaceChildren();
    for (const a of SENSORY_AXES) {
      const v = r ? r[a.key] : null;
      if (v != null) statsEl.append(element('span', 'sensory-axis-pill', `${a.label} ${v}`));
    }
  };

  const paintRadar = () => {
    if (rWrap) {
      rWrap.replaceChildren(buildSensoryRadarSvg(summary.radar, {
        compact, accentHex: leadHex, layers, layerColors, focusIdx,
      }));
    }
    paintStats();
    legendBtns.forEach((btn, idx) => {
      const isAct = focusIdx === idx;
      const isDim = focusIdx != null && focusIdx !== idx;
      btn.classList.toggle('active', isAct);
      btn.classList.toggle('dim', isDim);
      btn.setAttribute('aria-pressed', String(isAct));
    });
    if (resetBtn) resetBtn.hidden = focusIdx == null;
  };

  if (rWrap) {
    box.append(rWrap);
  }

  const info = element('div', 'sensory-summary-info');
  const head = element('div', 'sensory-summary-head');
  const badgeText = multi
    ? `${layers.length} 人叠加 · ${summary.count} 次品鉴`
    : (layers.length === 1 && layers[0].label
      ? `${layers[0].label} · ${summary.count} 次品鉴`
      : `${summary.count} 次品鉴`);
  head.append(
    element('strong', '', opts.title || (compact ? '多人风味雷达' : '这杯五维风味')),
    element('span', 'sensory-cnt-badge' + (multi ? ' is-multi' : ''), badgeText),
  );
  info.append(head);

  if (multi) {
    const legend = element('div', 'radar-legend');
    const seenSig = new Map();
    legendBtns = layers.map((layer, idx) => {
      const sig = _radarSig(layer.radar);
      const isDup = (seenSig.get(sig) || 0) > 0;
      seenSig.set(sig, (seenSig.get(sig) || 0) + 1);
      const btn = element('button', 'radar-legend-chip');
      btn.type = 'button';
      btn.setAttribute('aria-pressed', 'false');
      btn.title = `点按单独高亮「${layer.label}」的五维雷达，再点恢复多人叠加`;
      const lbl = layer.count > 1 ? `${layer.label} ×${layer.count}` : layer.label;
      btn.append(_legendDotSvg(layerColors[idx], isDup), document.createTextNode(lbl));
      btn.addEventListener('click', () => {
        focusIdx = focusIdx === idx ? null : idx;
        paintRadar();
      });
      legend.append(btn);
      return btn;
    });
    resetBtn = element('button', 'radar-legend-reset', '全部叠加');
    resetBtn.type = 'button';
    resetBtn.hidden = true;
    resetBtn.addEventListener('click', () => {
      focusIdx = null;
      paintRadar();
    });
    legend.append(resetBtn);
    info.append(legend);
  }

  if (summary.colors && summary.colors.length) {
    const cRow = element('div', 'sensory-tag-row');
    for (const item of summary.colors) {
      const def = SENSORY_COLOR_MAP[item.key];
      if (!def) continue;
      const pill = element('span', `sc-badge sc-${item.key}`);
      pill.append(element('i', 'sc-mini-dot'), document.createTextNode(item.count > 1 ? `${def.tag} ×${item.count}` : def.tag));
      cRow.append(pill);
    }
    info.append(cRow);
  }

  if (summary.notes && summary.notes.length) {
    const nRow = element('div', 'sensory-tag-row');
    for (const item of summary.notes) {
      const ck = _fruitColorKey(item.name);
      nRow.append(element('span', `sc-note-pill sc-${ck}`, item.count > 1 ? `${item.name} ×${item.count}` : item.name));
    }
    info.append(nRow);
  }

  if (statsEl) info.append(statsEl);

  paintRadar();
  box.append(info);
  return box;
}

function renderBrewSensorySummary(summary) {
  const host = $('brew-sensory-summary');
  if (!host) return;
  const block = buildSensorySummaryBlock(summary, {compact: false, title: '这杯五维风味'});
  if (!block) {
    host.hidden = true;
    host.replaceChildren();
    return;
  }
  host.hidden = false;
  host.replaceChildren(block);
}

function appendCommentSensory(box, s) {
  if (!s || typeof s !== 'object') return;
  const hasC = Array.isArray(s.colors) && s.colors.length > 0;
  const hasN = Array.isArray(s.notes) && s.notes.length > 0;
  const hasR = s.radar && Object.keys(s.radar).length > 0;
  if (!hasC && !hasN && !hasR) return;
  const wrap = element('div', 'comment-sensory');
  if (hasC) {
    for (const k of s.colors) {
      const def = SENSORY_COLOR_MAP[k];
      if (!def) continue;
      const p = element('span', `sc-badge sc-${k}`);
      p.append(element('i', 'sc-mini-dot'), document.createTextNode(def.tag));
      wrap.append(p);
    }
  }
  if (hasN) {
    for (const n of s.notes) {
      wrap.append(element('span', `sc-note-pill sc-${_fruitColorKey(n)}`, n));
    }
  }
  if (hasR) {
    const bits = SENSORY_AXES.filter(a => s.radar[a.key] != null).map(a => `${a.short}${s.radar[a.key]}`);
    if (bits.length) wrap.append(element('span', 'comment-radar-mini', bits.join(' · ')));
  }
  box.append(wrap);
}

function drawPosterSensoryRadar(ctx, x, y, w, h, summary, font) {
  if (!summary || !summary.radar) return;
  const leadKey = summary.colors && summary.colors[0] ? summary.colors[0].key : '';
  const accent = (SENSORY_COLOR_MAP[leadKey] && SENSORY_COLOR_MAP[leadKey].hex) || '#385b43';

  // Soft card frame
  ctx.save();
  ctx.beginPath();
  ctx.roundRect(x, y, w, h, 14);
  ctx.fillStyle = '#f8f6ef'; ctx.fill();
  ctx.strokeStyle = '#e2e0d4'; ctx.lineWidth = 1.5; ctx.stroke();

  // Left: 5D radar chart
  const cx = x + 112, cy = y + h / 2 + 4, maxR = 54;
  for (let lv = 1; lv <= 5; lv++) {
    const r = (maxR * lv) / 5;
    ctx.beginPath();
    for (let i = 0; i < 5; i++) {
      const [px, py] = _radarPt(cx, cy, r, i);
      if (i === 0) ctx.moveTo(px, py); else ctx.lineTo(px, py);
    }
    ctx.closePath();
    ctx.strokeStyle = lv === 5 ? '#c8cdc0' : '#e2e4da';
    ctx.lineWidth = lv === 5 ? 1.2 : 0.9;
    ctx.stroke();
  }
  for (let i = 0; i < 5; i++) {
    const [px, py] = _radarPt(cx, cy, maxR, i);
    ctx.beginPath(); ctx.moveTo(cx, cy); ctx.lineTo(px, py);
    ctx.strokeStyle = '#dfe2d7'; ctx.lineWidth = 1; ctx.stroke();
  }
  const layers = Array.isArray(summary.layers)
    ? summary.layers.filter(l => l && l.radar && SENSORY_AXES.some(a => Number(l.radar[a.key]) > 0))
    : [];
  if (layers.length >= 2) {
    const lColors = _resolveLayerColors(layers, accent);
    const seen = new Set();
    layers.forEach((layer, idx) => {
      const sig = _radarSig(layer.radar);
      const isDup = seen.has(sig);
      seen.add(sig);
      ctx.save();
      ctx.beginPath();
      SENSORY_AXES.forEach((a, i) => {
        const v = Math.max(0.25, Math.min(5, Number(layer.radar[a.key]) || 0.25));
        const [px, py] = _radarPt(cx, cy, (maxR * v) / 5, i);
        if (i === 0) ctx.moveTo(px, py); else ctx.lineTo(px, py);
      });
      ctx.closePath();
      ctx.fillStyle = lColors[idx] + '26'; ctx.fill();
      ctx.strokeStyle = lColors[idx]; ctx.lineWidth = 2.1;
      if (isDup) ctx.setLineDash([5, 3]);
      ctx.stroke();
      ctx.restore();
    });
  } else {
    ctx.beginPath();
    SENSORY_AXES.forEach((a, i) => {
      const v = Math.max(0.25, Math.min(5, Number(summary.radar[a.key]) || 0.25));
      const [px, py] = _radarPt(cx, cy, (maxR * v) / 5, i);
      if (i === 0) ctx.moveTo(px, py); else ctx.lineTo(px, py);
    });
    ctx.closePath();
    ctx.fillStyle = accent + '38'; ctx.fill();
    ctx.strokeStyle = accent; ctx.lineWidth = 2.4; ctx.stroke();
  }

  ctx.font = `600 12px ${font}`;
  ctx.fillStyle = '#4e5548';
  ctx.textBaseline = 'middle';
  SENSORY_AXES.forEach((a, i) => {
    const [lx, ly] = _radarPt(cx, cy, maxR + 18, i);
    ctx.textAlign = i === 0 ? 'center' : (i === 1 || i === 2 ? 'left' : 'right');
    const ox = i === 1 || i === 2 ? lx - 4 : (i === 3 || i === 4 ? lx + 4 : lx);
    ctx.fillText(a.label, ox, ly);
  });
  ctx.textAlign = 'left';

  // Right: title, colors, fruit notes & 5D numeric summary
  const rx = x + 236, rw = w - 252;
  let ry = y + 18;
  ctx.textBaseline = 'top';
  ctx.font = `700 15px ${font}`;
  ctx.fillStyle = '#292e25';
  const hdrTitle = layers.length >= 2
    ? `五维风味雷达 · ${layers.length} 人叠加（${summary.count} 次品鉴）`
    : `五维风味雷达 · ${summary.count} 次共饮品鉴`;
  ctx.fillText(hdrTitle, rx, ry);
  ry += 28;

  if (summary.colors && summary.colors.length) {
    let px = rx;
    ctx.font = `600 13px ${font}`;
    for (const c of summary.colors.slice(0, 3)) {
      const def = SENSORY_COLOR_MAP[c.key];
      if (!def) continue;
      const lbl = def.tag;
      const tw = ctx.measureText(lbl).width + 26;
      if (px + tw > rx + rw) break;
      ctx.beginPath(); ctx.roundRect(px, ry, tw, 24, 12);
      ctx.fillStyle = '#ffffff'; ctx.fill();
      ctx.strokeStyle = def.hex + '88'; ctx.lineWidth = 1.2; ctx.stroke();
      ctx.beginPath(); ctx.arc(px + 11, ry + 12, 4.5, 0, Math.PI * 2);
      ctx.fillStyle = def.hex; ctx.fill();
      ctx.fillStyle = '#333a2f'; ctx.textBaseline = 'middle';
      ctx.fillText(lbl, px + 20, ry + 12.5);
      px += tw + 7;
    }
    ry += 32;
  }

  if (summary.notes && summary.notes.length) {
    let px = rx;
    ctx.font = `500 13px ${font}`;
    for (const n of summary.notes.slice(0, 5)) {
      const tw = ctx.measureText(n.name).width + 18;
      if (px + tw > rx + rw) break;
      ctx.beginPath(); ctx.roundRect(px, ry, tw, 24, 12);
      ctx.fillStyle = '#edf2ec'; ctx.fill();
      ctx.fillStyle = '#2f523b'; ctx.textBaseline = 'middle';
      ctx.fillText(n.name, px + 9, ry + 12.5);
      px += tw + 6;
    }
    ry += 32;
  }

  ctx.textBaseline = 'top';
  ctx.font = `500 13.5px ${font}`;
  ctx.fillStyle = '#535c4e';
  const scores = SENSORY_AXES.filter(a => summary.radar[a.key] != null).map(a => `${a.label} ${summary.radar[a.key]}`).join('  ·  ');
  ctx.fillText(scores, rx, ry + 4);
  ctx.restore();
}

function initSensoryUI() {
  _renderSensoryComposer();
}

if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', initSensoryUI, {once: true});
else queueMicrotask(initSensoryUI);
