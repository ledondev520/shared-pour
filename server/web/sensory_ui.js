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
let _brewBgSummary = null;
let _brewBgFocusIdx = null;
let _composerBgSyncFn = null;
const _revealedBlindBrews = new Set();

function _hasMySensoryOnBrew(brew) {
  if (!brew || !Array.isArray(brew.comments)) return false;
  return brew.comments.some(c => {
    const mine = Boolean(c && (c.is_mine || (typeof myCommentIds !== 'undefined' && myCommentIds.has(c.id))));
    return mine && c.sensory && typeof c.sensory === 'object';
  });
}

function isCurrentBrewBlind() {
  if (typeof current === 'undefined' || !current || !current.id) return false;
  if (_revealedBlindBrews.has(current.id)) return false;
  const sum = current.sensory_summary;
  if (!sum || !sum.count) return false;
  return !_hasMySensoryOnBrew(current);
}

function revealCurrentBrewBlind() {
  if (typeof current === 'undefined' || !current || !current.id) return;
  _revealedBlindBrews.add(current.id);
  if (typeof trackUxEvent === 'function') trackUxEvent('blind_reveal', `brew:${current.id}`);
  renderBrewSensorySummary(current.sensory_summary);
  if (typeof renderComments === 'function') renderComments(current.comments, true);
}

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

function _buildInteractiveRadarSvg(accentHex, onDragAxis) {
  const w = 194, h = 166, cx = 97, cy = 85, maxR = 46;
  const svg = _svgEl('svg', {
    class: 'radar-svg sc-radar-interactive',
    viewBox: `0 0 ${w} ${h}`,
    role: 'group',
    'aria-label': '可拖拽五维风味雷达图',
  });

  // Concentric pentagon webs (1..5)
  for (let lv = 1; lv <= 5; lv++) {
    const r = (maxR * lv) / 5;
    const pts = SENSORY_AXES.map((_, i) => _radarPt(cx, cy, r, i).map(n => n.toFixed(1)).join(',')).join(' ');
    svg.append(_svgEl('polygon', {
      points: pts,
      fill: lv === 5 ? '#faf8f2' : 'none',
      stroke: lv === 5 ? '#cfd4c6' : '#e4e5dc',
      'stroke-width': lv === 5 ? '1.15' : '0.8',
    }));
  }

  // Radial spokes
  const spokeEls = [];
  for (let i = 0; i < 5; i++) {
    const [x2, y2] = _radarPt(cx, cy, maxR, i);
    const sp = _svgEl('line', {
      x1: cx.toFixed(1), y1: cy.toFixed(1), x2: x2.toFixed(1), y2: y2.toFixed(1),
      stroke: '#dfe2d7', 'stroke-width': '1',
      class: 'sc-ir-spoke',
    });
    svg.append(sp);
    spokeEls.push(sp);
  }

  // Background group overlay layers (unified canvas: existing tasters underneath user's draggable polygon!)
  const bgGroup = _svgEl('g', {class: 'sc-ir-bg-group'});
  svg.append(bgGroup);

  const dataPoly = _svgEl('polygon', {
    points: '',
    fill: accentHex, 'fill-opacity': '0.24',
    stroke: accentHex, 'stroke-width': '2.1', 'stroke-linejoin': 'round',
    class: 'sc-ir-poly',
  });
  svg.append(dataPoly);

  // Draggable vertex handles + large invisible touch targets
  const handleRings = [];
  const handleDots = [];
  const hitCircles = [];
  const lblEls = [];
  const lblR = maxR + 19;

  SENSORY_AXES.forEach((a, i) => {
    const ring = _svgEl('circle', {
      cx: cx.toFixed(1), cy: cy.toFixed(1), r: '8.5',
      fill: accentHex, 'fill-opacity': '0',
      class: 'sc-ir-halo',
    });
    const dot = _svgEl('circle', {
      cx: cx.toFixed(1), cy: cy.toFixed(1), r: '4.2',
      fill: '#fffef9', stroke: '#b8bfb0', 'stroke-width': '1.6',
      class: 'sc-ir-dot',
    });
    const hit = _svgEl('circle', {
      cx: cx.toFixed(1), cy: cy.toFixed(1), r: '15',
      fill: 'transparent',
      class: 'sc-ir-hit',
    });
    hit.dataset.axisIdx = String(i);
    svg.append(ring, dot, hit);
    handleRings.push(ring);
    handleDots.push(dot);
    hitCircles.push(hit);

    const [lx, ly] = _radarPt(cx, cy, lblR, i);
    const anchor = i === 0 ? 'middle' : (i === 1 || i === 2 ? 'start' : 'end');
    const ox = i === 1 || i === 2 ? lx - 4 : (i === 3 || i === 4 ? lx + 4 : lx);
    const oy = i === 0 ? ly + 3 : (i === 2 || i === 3 ? ly + 6 : ly + 3);
    const t = _svgEl('text', {
      x: ox.toFixed(1), y: oy.toFixed(1),
      'text-anchor': anchor,
      class: 'radar-lbl sc-ir-lbl',
    });
    t.textContent = a.label;
    svg.append(t);
    lblEls.push(t);
  });

  let dragIdx = -1;
  let lastBgSummary = null;
  let lastBgFocus = null;
  let lastDraftRadar = null;
  let lastActiveHex = accentHex;

  const clientToSvg = (ev) => {
    const rect = svg.getBoundingClientRect();
    if (!rect.width || !rect.height) return [cx, cy];
    return [((ev.clientX - rect.left) / rect.width) * w, ((ev.clientY - rect.top) / rect.height) * h];
  };
  const pickAxisIdx = (px, py, evTarget) => {
    const explicit = evTarget?.dataset?.axisIdx;
    if (explicit != null && explicit !== '') return Number(explicit);
    const ang = Math.atan2(py - cy, px - cx);
    let best = 0, bestDiff = Infinity;
    for (let i = 0; i < 5; i++) {
      const a = -Math.PI / 2 + (i * 2 * Math.PI) / 5;
      let d = Math.abs(Math.atan2(Math.sin(ang - a), Math.cos(ang - a)));
      if (d < bestDiff) { bestDiff = d; best = i; }
    }
    return best;
  };
  const projectAxisVal = (idx, px, py) => {
    const a = -Math.PI / 2 + (idx * 2 * Math.PI) / 5;
    const proj = (px - cx) * Math.cos(a) + (py - cy) * Math.sin(a);
    return Math.max(1, Math.min(5, Math.round((proj / maxR) * 5)));
  };

  const paintBg = (bgSum, focusIdx) => {
    lastBgSummary = bgSum || null;
    lastBgFocus = focusIdx;
    bgGroup.replaceChildren();
    if (!bgSum) return;
    const leadKey = bgSum.colors && bgSum.colors[0] ? bgSum.colors[0].key : '';
    const bgLeadHex = (SENSORY_COLOR_MAP[leadKey] && SENSORY_COLOR_MAP[leadKey].hex) || '#385b43';
    const rawLayers = Array.isArray(bgSum.layers)
      ? bgSum.layers.filter(l => l && l.radar && SENSORY_AXES.some(a => Number(l.radar[a.key]) > 0))
      : [];
    const hasDraft = lastDraftRadar && SENSORY_AXES.some(a => Number(lastDraftRadar[a.key]) > 0);
    const fIdx = (typeof focusIdx === 'number' && focusIdx >= 0 && focusIdx < rawLayers.length) ? focusIdx : null;

    if (rawLayers.length > 0) {
      const lColors = _resolveLayerColors(rawLayers, bgLeadHex);
      const multi = rawLayers.length >= 2;
      const seenSigs = new Map();
      const order = rawLayers.map((_, i) => i);
      if (fIdx != null) order.sort((a, b) => (a === fIdx ? 1 : (b === fIdx ? -1 : a - b)));
      for (const i of order) {
        const layer = rawLayers[i];
        const col = lColors[i];
        const sig = _radarSig(layer.radar);
        const dupRank = seenSigs.get(sig) || 0;
        seenSigs.set(sig, dupRank + 1);
        const verts = SENSORY_AXES.map((a, ai) => {
          const v = Math.max(0.25, Math.min(5, Number(layer.radar[a.key]) || 0.25));
          return _radarPt(cx, cy, (maxR * v) / 5, ai);
        });
        const isFocus = fIdx === i;
        const isDup = fIdx == null && multi && dupRank > 0;
        const fillOp = fIdx != null ? (isFocus ? 0.24 : 0.03) : (hasDraft ? 0.08 : (isDup ? 0.12 : 0.16));
        const strokeOp = fIdx != null ? (isFocus ? 0.96 : 0.25) : (hasDraft ? 0.48 : 0.88);
        const attrs = {
          points: verts.map(p => p.map(n => n.toFixed(1)).join(',')).join(' '),
          fill: col, 'fill-opacity': String(fillOp),
          stroke: col, 'stroke-opacity': String(strokeOp),
          'stroke-width': isFocus ? '2.1' : '1.7',
          'stroke-linejoin': 'round',
        };
        if (isDup) attrs['stroke-dasharray'] = '5 3.2';
        bgGroup.append(_svgEl('polygon', attrs));
        if (!hasDraft && (fIdx == null || isFocus)) {
          verts.forEach(([vx, vy], ai) => {
            if (Number(layer.radar[SENSORY_AXES[ai].key]) > 0) {
              bgGroup.append(_svgEl('circle', isDup
                ? {cx: vx.toFixed(1), cy: vy.toFixed(1), r: '4.1', fill: 'none', stroke: col, 'stroke-width': '1.3'}
                : {cx: vx.toFixed(1), cy: vy.toFixed(1), r: '2.6', fill: col, stroke: '#fffef9', 'stroke-width': '1.0'}));
            }
          });
        }
      }
    } else if (bgSum.radar && SENSORY_AXES.some(a => Number(bgSum.radar[a.key]) > 0)) {
      const verts = SENSORY_AXES.map((a, ai) => {
        const v = Math.max(0.25, Math.min(5, Number(bgSum.radar[a.key]) || 0.25));
        return _radarPt(cx, cy, (maxR * v) / 5, ai);
      });
      bgGroup.append(_svgEl('polygon', {
        points: verts.map(p => p.map(n => n.toFixed(1)).join(',')).join(' '),
        fill: bgLeadHex, 'fill-opacity': hasDraft ? '0.08' : '0.18',
        stroke: bgLeadHex, 'stroke-opacity': hasDraft ? '0.45' : '0.85',
        'stroke-width': '1.7', 'stroke-linejoin': 'round',
      }));
    }
  };

  const sync = (radar, activeHex, activeIdx = -1, bgSum = lastBgSummary, bgFocus = lastBgFocus) => {
    lastDraftRadar = radar;
    lastActiveHex = activeHex || accentHex;
    const hex = lastActiveHex;
    paintBg(bgSum, bgFocus);

    const hasAny = radar && SENSORY_AXES.some(a => Number(radar[a.key]) > 0);
    if (hasAny) {
      const verts = SENSORY_AXES.map((a, i) => {
        const v = Math.max(0.25, Math.min(5, Number(radar[a.key]) || 0.25));
        return _radarPt(cx, cy, (maxR * v) / 5, i);
      });
      dataPoly.setAttribute('points', verts.map(p => p.map(n => n.toFixed(1)).join(',')).join(' '));
      dataPoly.setAttribute('fill', hex);
      dataPoly.setAttribute('stroke', hex);
      dataPoly.setAttribute('fill-opacity', '0.24');
      dataPoly.setAttribute('stroke-opacity', '0.98');
    } else {
      dataPoly.setAttribute('points', '');
      dataPoly.setAttribute('fill-opacity', '0');
      dataPoly.setAttribute('stroke-opacity', '0');
    }

    const bgLayers = Array.isArray(bgSum?.layers)
      ? bgSum.layers.filter(l => l && l.radar && SENSORY_AXES.some(a => Number(l.radar[a.key]) > 0))
      : [];
    const bgFocusRadar = (typeof bgFocus === 'number' && bgFocus >= 0 && bgFocus < bgLayers.length)
      ? bgLayers[bgFocus].radar
      : (bgSum?.radar || null);

    SENSORY_AXES.forEach((a, i) => {
      const val = Number(radar?.[a.key]) || 0;
      const bgVal = bgFocusRadar && Number(bgFocusRadar[a.key]) > 0 ? Number(bgFocusRadar[a.key]) : null;
      const isDrag = i === activeIdx;
      const rPos = val > 0 ? (maxR * val) / 5 : (maxR * 0.48);
      const [vx, vy] = _radarPt(cx, cy, rPos, i);
      handleRings[i].setAttribute('cx', vx.toFixed(1));
      handleRings[i].setAttribute('cy', vy.toFixed(1));
      handleRings[i].setAttribute('fill', hex);
      handleRings[i].setAttribute('fill-opacity', isDrag ? '0.24' : (val > 0 ? '0.14' : '0'));
      handleDots[i].setAttribute('cx', vx.toFixed(1));
      handleDots[i].setAttribute('cy', vy.toFixed(1));
      handleDots[i].setAttribute('r', isDrag ? '5.4' : (val > 0 ? '4.2' : '3.0'));
      handleDots[i].setAttribute('fill', val > 0 ? hex : '#fffef9');
      handleDots[i].setAttribute('stroke', val > 0 ? '#fffef9' : '#b7beb0');
      handleDots[i].setAttribute('stroke-width', val > 0 ? '1.5' : '1.3');
      handleDots[i].setAttribute('opacity', val > 0 || !bgSum ? '1' : '0.72');
      hitCircles[i].setAttribute('cx', vx.toFixed(1));
      hitCircles[i].setAttribute('cy', vy.toFixed(1));
      spokeEls[i].setAttribute('stroke', isDrag ? hex : '#dfe2d7');
      spokeEls[i].setAttribute('stroke-width', isDrag ? '1.6' : '1');
      if (val > 0) lblEls[i].textContent = `${a.label}${val}`;
      else if (bgVal != null) lblEls[i].textContent = `${a.label}${Number.isInteger(bgVal) ? bgVal : bgVal.toFixed(1)}`;
      else lblEls[i].textContent = a.label;
      lblEls[i].classList.toggle('active', isDrag);
    });
  };

  svg.addEventListener('pointerdown', ev => {
    if (ev.button !== 0 && ev.pointerType === 'mouse') return;
    const [px, py] = clientToSvg(ev);
    if (Math.hypot(px - cx, py - cy) > maxR + 26) return;
    dragIdx = pickAxisIdx(px, py, ev.target);
    try { svg.setPointerCapture?.(ev.pointerId); } catch {}
    svg.classList.add('dragging');
    onDragAxis(SENSORY_AXES[dragIdx].key, projectAxisVal(dragIdx, px, py), dragIdx);
  });
  svg.addEventListener('pointermove', ev => {
    if (dragIdx < 0) return;
    const [px, py] = clientToSvg(ev);
    onDragAxis(SENSORY_AXES[dragIdx].key, projectAxisVal(dragIdx, px, py), dragIdx);
  });
  const endDrag = ev => {
    if (dragIdx < 0) return;
    dragIdx = -1;
    svg.classList.remove('dragging');
    try { svg.releasePointerCapture?.(ev.pointerId); } catch {}
    onDragAxis(null, null, -1);
  };
  svg.addEventListener('pointerup', endDrag);
  svg.addEventListener('pointercancel', endDrag);

  return {svg, sync};
}

function _renderSensoryComposer() {
  const host = $('sensory-composer');
  if (!host) return;
  const leadColor = _sensDraft.colors.length ? SENSORY_COLOR_MAP[_sensDraft.colors[0]] : null;
  const accentHex = leadColor?.hex || '#385b43';
  host.style.setProperty('--sc-accent', accentHex);

  const head = element('div', 'sc-head');
  const titleWrap = element('div', 'sc-head-left');
  titleWrap.append(element('span', 'sc-title', '风味色'));
  const headActs = element('div', 'sc-head-actions');

  const clr = element('button', 'sc-clear-btn', '清空');
  clr.type = 'button';
  clr.hidden = !getDraftSensory();
  clr.addEventListener('click', () => {
    resetSensoryComposer();
  });

  const saveBtn = element('button', 'sc-save-btn', '保存');
  saveBtn.type = 'button';
  saveBtn.hidden = !getDraftSensory();
  saveBtn.addEventListener('click', () => {
    const form = $('comment-form');
    if (!form) return;
    if (typeof form.requestSubmit === 'function') form.requestSubmit();
    else form.dispatchEvent(new Event('submit', {bubbles: true, cancelable: true}));
  });
  headActs.append(clr, saveBtn);
  head.append(titleWrap, headActs);

  // Step 1: 6 flavor color circles (each person freely selects any color(s) they perceive)
  const swRow = element('div', 'sc-swatch-row');
  for (const c of SENSORY_COLORS) {
    const picked = _sensDraft.colors.includes(c.key);
    const btn = element('button', `sc-swatch sc-${c.key}` + (picked ? ' picked' : ''));
    btn.type = 'button';
    btn.setAttribute('aria-pressed', String(picked));
    btn.title = c.tag;
    btn.append(element('span', 'sc-dot'), element('span', 'sc-swatch-lbl', c.short));
    btn.addEventListener('click', () => _toggleColorKey(c.key));
    swRow.append(btn);
  }

  // Keep fruit rows visible for EVERY selected color simultaneously until toggled off
  const selectedCols = _sensDraft.colors.map(k => SENSORY_COLOR_MAP[k]).filter(Boolean);
  const fruitGroups = selectedCols.length ? element('div', 'sc-fruit-groups') : null;
  if (fruitGroups) {
    for (const col of selectedCols) {
      const fRow = element('div', 'sc-fruit-row');
      fRow.append(element('span', `sc-fruit-hint sc-${col.key}`, col.tag));
      for (const f of col.fruits) {
        const on = _sensDraft.notes.includes(f);
        const fb = element('button', `sc-fruit-btn sc-${col.key}` + (on ? ' picked' : ''), f);
        fb.type = 'button';
        fb.setAttribute('aria-pressed', String(on));
        fb.addEventListener('click', () => _toggleFruitNote(f, col.key));
        fRow.append(fb);
      }
      fruitGroups.append(fRow);
    }
  }

  // Only show orphan selected-fruit chips if their color circle was untoggled
  const orphanNotes = _sensDraft.notes.filter(f => !_sensDraft.colors.includes(_fruitColorKey(f)));
  const pickedWrap = orphanNotes.length ? element('div', 'sc-picked-row') : null;
  if (pickedWrap) {
    for (const f of orphanNotes) {
      const ck = _fruitColorKey(f);
      const chip = element('button', `sc-picked-chip sc-${ck}`, `${f} ×`);
      chip.type = 'button';
      chip.addEventListener('click', () => _toggleFruitNote(f, ck));
      pickedWrap.append(chip);
    }
  }

  // Step 2: 5 tactile detent sliders + directly draggable 5D radar synced in real time
  const radarRow = element('div', 'sc-radar-row');
  const slidersWrap = element('div', 'sc-sliders');
  const sliderControllers = new Map();
  let interactiveRadar = null;

  const _effectiveBg = () => {
    // Blind-tasting guardrail: never display others' polygons before the user submits,
    // or while actively dragging/editing a new rating.
    if (isCurrentBrewBlind() || Boolean(getDraftSensory())) return null;
    return _brewBgSummary;
  };

  const syncAllAxes = (activeRadarIdx = -1) => {
    const hasDraft = Boolean(getDraftSensory());
    clr.hidden = !hasDraft;
    saveBtn.hidden = !hasDraft;
    head.classList.toggle('has-draft', hasDraft);
    for (const [key, ctrl] of sliderControllers.entries()) {
      ctrl.paint(Number(_sensDraft.radar[key]) || 0);
    }
    if (interactiveRadar) interactiveRadar.sync(_sensDraft.radar, accentHex, activeRadarIdx, _effectiveBg(), _brewBgFocusIdx);
  };

  _composerBgSyncFn = () => {
    if (interactiveRadar) interactiveRadar.sync(_sensDraft.radar, accentHex, -1, _effectiveBg(), _brewBgFocusIdx);
  };

  const setAxisValue = (key, val, activeRadarIdx = -1) => {
    if (key) {
      if (!val || val < 1) delete _sensDraft.radar[key];
      else _sensDraft.radar[key] = Math.max(1, Math.min(5, Math.round(val)));
    }
    syncAllAxes(activeRadarIdx);
  };

  SENSORY_AXES.forEach((ax, axIdx) => {
    const row = element('div', 'sc-slider-row');
    row.append(element('span', 'sc-axis-lbl', ax.label));

    const track = element('div', 'sc-slider-track');
    track.setAttribute('role', 'slider');
    track.setAttribute('tabindex', '0');
    track.setAttribute('aria-label', `${ax.label}评分`);
    track.setAttribute('aria-valuemin', '0');
    track.setAttribute('aria-valuemax', '5');

    const inner = element('div', 'sc-slider-inner');
    const rail = element('div', 'sc-slider-rail');
    const fill = element('div', 'sc-slider-fill');
    rail.append(fill);

    const ticks = element('div', 'sc-slider-ticks');
    const tickEls = [];
    for (let n = 1; n <= 5; n++) {
      const tk = element('span', 'sc-slider-tick');
      ticks.append(tk);
      tickEls.push(tk);
    }

    const thumb = element('span', 'sc-slider-thumb');
    inner.append(rail, ticks, thumb);
    track.append(inner);

    const valBtn = element('button', 'sc-val-btn', '—');
    valBtn.type = 'button';
    valBtn.setAttribute('aria-label', `清除${ax.label}评分`);

    const paint = (val) => {
      const rated = val >= 1 && val <= 5;
      const pct = rated ? ((val - 1) / 4) * 100 : 0;
      track.classList.toggle('rated', rated);
      track.setAttribute('aria-valuenow', String(rated ? val : 0));
      fill.style.width = rated ? `${pct}%` : '0%';
      thumb.style.left = `${pct}%`;
      tickEls.forEach((tk, ti) => tk.classList.toggle('passed', rated && (ti + 1) <= val));
      valBtn.textContent = rated ? String(val) : '—';
      valBtn.classList.toggle('rated', rated);
      valBtn.title = rated ? `点按清除${ax.label}` : '';
    };

    const valFromX = (clientX) => {
      const rect = inner.getBoundingClientRect();
      if (!rect.width) return 3;
      const frac = Math.max(0, Math.min(1, (clientX - rect.left) / rect.width));
      return Math.round(frac * 4) + 1;
    };

    let dragging = false;
    track.addEventListener('pointerdown', ev => {
      if (ev.button !== 0 && ev.pointerType === 'mouse') return;
      dragging = true;
      track.classList.add('dragging');
      try { track.setPointerCapture?.(ev.pointerId); } catch {}
      setAxisValue(ax.key, valFromX(ev.clientX), axIdx);
    });
    track.addEventListener('pointermove', ev => {
      if (!dragging) return;
      const next = valFromX(ev.clientX);
      if (_sensDraft.radar[ax.key] !== next) setAxisValue(ax.key, next, axIdx);
    });
    const endTrackDrag = ev => {
      if (!dragging) return;
      dragging = false;
      track.classList.remove('dragging');
      try { track.releasePointerCapture?.(ev.pointerId); } catch {}
      syncAllAxes(-1);
    };
    track.addEventListener('pointerup', endTrackDrag);
    track.addEventListener('pointercancel', endTrackDrag);
    track.addEventListener('keydown', ev => {
      const cur = Number(_sensDraft.radar[ax.key]) || 0;
      if (ev.key === 'ArrowRight' || ev.key === 'ArrowUp') {
        ev.preventDefault();
        setAxisValue(ax.key, Math.min(5, cur + 1));
      } else if (ev.key === 'ArrowLeft' || ev.key === 'ArrowDown') {
        ev.preventDefault();
        setAxisValue(ax.key, cur <= 1 ? 0 : cur - 1);
      } else if (ev.key === 'Backspace' || ev.key === 'Delete') {
        ev.preventDefault();
        setAxisValue(ax.key, 0);
      }
    });

    valBtn.addEventListener('click', () => {
      if (_sensDraft.radar[ax.key]) setAxisValue(ax.key, 0);
    });

    sliderControllers.set(ax.key, {paint});
    row.append(track, valBtn);
    slidersWrap.append(row);
  });

  const previewWrap = element('div', 'sc-radar-preview');
  interactiveRadar = _buildInteractiveRadarSvg(accentHex, (key, val, idx) => setAxisValue(key, val, idx));
  previewWrap.append(interactiveRadar.svg);
  radarRow.append(slidersWrap, previewWrap);

  syncAllAxes(-1);
  const hadChildren = host.childElementCount > 0;
  const topBefore = hadChildren ? host.getBoundingClientRect().top : null;
  host.replaceChildren(head, swRow, ...(fruitGroups ? [fruitGroups] : []), ...(pickedWrap ? [pickedWrap] : []), radarRow);
  if (topBefore != null) {
    const delta = host.getBoundingClientRect().top - topBefore;
    if (Math.abs(delta) > 1) window.scrollBy(0, delta);
  }
}

function _formatBrewMetaText(brew) {
  if (!brew || typeof brew !== 'object') return '';
  const bits = [];
  if (brew.dose_g) bits.push(`${Number.isInteger(brew.dose_g) ? brew.dose_g : brew.dose_g.toFixed(1)}g粉`);
  if (brew.water_g) {
    const wStr = `${Math.round(brew.water_g)}g水`;
    bits.push(brew.ratio ? `${wStr} (1:${brew.ratio})` : wStr);
  }
  if (brew.temp_c) bits.push(`${brew.temp_c}°C`);
  if (brew.duration_s) {
    const s = Math.max(0, Math.round(brew.duration_s));
    bits.push(`${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`);
  }
  if (brew.grind_eval) bits.push(brew.grind_eval);
  return bits.join(' · ');
}

function jumpToBrewFromBean(brewId) {
  const id = Number(brewId);
  if (!id) return;
  if (typeof setView === 'function') setView('all');
  if (typeof applyBrewRole === 'function') applyBrewRole('barista', false);
  if (typeof selectBrew === 'function') selectBrew(id);
  window.scrollTo({top: 0, behavior: 'smooth'});
}

function buildSensorySummaryBlock(summary, opts = {}) {
  if (!summary || (!summary.radar && !(summary.colors && summary.colors.length) && !(summary.notes && summary.notes.length))) {
    return null;
  }
  const compact = Boolean(opts.compact);
  const hideRadar = Boolean(opts.hideRadar);
  const box = element('div', (compact ? 'bean-sensory-box' : 'brew-sensory-box') + (hideRadar ? ' no-radar' : ''));
  const leadKey = summary.colors && summary.colors[0] ? summary.colors[0].key : '';
  const leadHex = (SENSORY_COLOR_MAP[leadKey] && SENSORY_COLOR_MAP[leadKey].hex) || '#385b43';
  const layers = Array.isArray(summary.layers)
    ? summary.layers.filter(l => l && l.radar && SENSORY_AXES.some(a => Number(l.radar[a.key]) > 0))
    : [];
  const multi = layers.length >= 2;
  const hasAnyBrewLink = compact && layers.some(l => l.brew && l.brew.id);
  const showLegend = multi || hasAnyBrewLink;
  const layerColors = _resolveLayerColors(layers, leadHex);

  let focusIdx = null;
  const rWrap = (summary.radar && !hideRadar) ? element('div', 'sensory-radar-slot') : null;
  const statsEl = (summary.radar && !compact) ? element('div', 'sensory-axis-pills') : null;
  const brewLinkEl = hasAnyBrewLink ? element('div', 'radar-brew-link') : null;
  if (brewLinkEl) brewLinkEl.hidden = true;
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

  const paintBrewLink = () => {
    if (!brewLinkEl) return;
    const layer = focusIdx != null ? layers[focusIdx] : null;
    const brew = layer?.brew;
    if (!layer || !brew || !brew.id) {
      brewLinkEl.hidden = true;
      brewLinkEl.replaceChildren();
      return;
    }
    brewLinkEl.hidden = false;
    brewLinkEl.replaceChildren();
    const meta = element('div', 'radar-brew-meta');
    const titleBits = [`${layer.label} 那一杯`];
    if (layer.notes && layer.notes.length) titleBits.push(layer.notes.join('·'));
    meta.append(element('strong', 'radar-brew-who', titleBits.join(' · ')));
    const pTxt = _formatBrewMetaText(brew);
    if (pTxt) meta.append(element('span', 'radar-brew-params', pTxt));
    const goBtn = element('button', 'radar-brew-jump-btn', '看这杯曲线 ›');
    goBtn.type = 'button';
    goBtn.addEventListener('click', () => jumpToBrewFromBean(brew.id));
    brewLinkEl.append(meta, goBtn);
  };

  const paintRadar = () => {
    if (rWrap) {
      rWrap.replaceChildren(buildSensoryRadarSvg(summary.radar, {
        compact, accentHex: leadHex, layers, layerColors, focusIdx,
      }));
    }
    paintStats();
    paintBrewLink();
    legendBtns.forEach((btn, idx) => {
      const isAct = focusIdx === idx;
      const isDim = focusIdx != null && focusIdx !== idx;
      btn.classList.toggle('active', isAct);
      btn.classList.toggle('dim', isDim);
      btn.setAttribute('aria-pressed', String(isAct));
    });
    if (resetBtn) resetBtn.hidden = focusIdx == null || !multi;
    if (typeof opts.onFocusChange === 'function') opts.onFocusChange(focusIdx);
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

  if (showLegend) {
    const legend = element('div', 'radar-legend');
    const seenSig = new Map();
    legendBtns = layers.map((layer, idx) => {
      const sig = _radarSig(layer.radar);
      const isDup = (seenSig.get(sig) || 0) > 0;
      seenSig.set(sig, (seenSig.get(sig) || 0) + 1);
      const btn = element('button', 'radar-legend-chip');
      btn.type = 'button';
      btn.setAttribute('aria-pressed', 'false');
      btn.title = layer.brew?.id
        ? `点按查看「${layer.label}」的五维与对应冲煮参数`
        : `点按单独高亮「${layer.label}」的五维雷达`;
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
    if (brewLinkEl) info.append(brewLinkEl);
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
  _brewBgSummary = (summary && (summary.radar || (summary.layers && summary.layers.length))) ? summary : null;
  _brewBgFocusIdx = null;
  if (typeof _composerBgSyncFn === 'function') _composerBgSyncFn();
  if (!host) return;
  const hasComposer = Boolean($('sensory-composer'));
  if (summary && summary.count && isCurrentBrewBlind()) {
    const bar = element('div', 'sensory-blind-bar');
    const txt = element('span', 'sensory-blind-text', `已有 ${summary.count} 人评分 · 提交后揭晓`);
    const peek = element('button', 'sensory-blind-peek', '看大家');
    peek.type = 'button';
    peek.addEventListener('click', revealCurrentBrewBlind);
    bar.append(txt, peek);
    host.hidden = false;
    host.replaceChildren(bar);
    return;
  }
  const block = buildSensorySummaryBlock(summary, {
    compact: false,
    title: '这杯五维风味',
    hideRadar: hasComposer,
    onFocusChange: (idx) => {
      _brewBgFocusIdx = idx;
      if (typeof _composerBgSyncFn === 'function') _composerBgSyncFn();
    },
  });
  if (!block) {
    host.hidden = true;
    host.replaceChildren();
    return;
  }
  host.hidden = false;
  host.replaceChildren(block);
}

function appendCommentSensory(box, s, commentObj = null) {
  if (!s || typeof s !== 'object') return;
  const hasC = Array.isArray(s.colors) && s.colors.length > 0;
  const hasN = Array.isArray(s.notes) && s.notes.length > 0;
  const hasR = s.radar && Object.keys(s.radar).length > 0;
  if (!hasC && !hasN && !hasR) return;
  const isMine = Boolean(commentObj && (commentObj.is_mine || (typeof myCommentIds !== 'undefined' && myCommentIds.has(commentObj.id))));
  if (!isMine && isCurrentBrewBlind()) {
    const wrap = element('div', 'comment-sensory');
    wrap.append(element('span', 'comment-blind-pill', '提交后揭晓'));
    box.append(wrap);
    return;
  }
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

function _posterRoundRectPath(ctx, x, y, w, h, r) {
  const rad = Math.max(0, Math.min(r, w / 2, h / 2));
  ctx.beginPath();
  ctx.moveTo(x + rad, y);
  ctx.arcTo(x + w, y, x + w, y + h, rad);
  ctx.arcTo(x + w, y + h, x, y + h, rad);
  ctx.arcTo(x, y + h, x, y, rad);
  ctx.arcTo(x, y, x + w, y, rad);
  ctx.closePath();
}

function _posterStandoutLabel(sortedAxes) {
  if (!sortedAxes || !sortedAxes.length) return '';
  const singleMap = {
    aroma: '香气突出',
    acidity: '酸质清亮',
    sweetness: '甜感饱满',
    body: '醇厚顺滑',
    aftertaste: '余韵突出',
  };
  const pairMap = {
    'acidity+aroma': '香酸清亮',
    'aroma+sweetness': '香甜饱满',
    'aftertaste+aroma': '花香悠长',
    'acidity+sweetness': '酸甜平衡',
    'acidity+aftertaste': '酸亮回甘',
    'aftertaste+sweetness': '甜润回甘',
    'body+sweetness': '醇甜顺滑',
    'aftertaste+body': '醇厚悠长',
    'aroma+body': '醇香浓郁',
    'acidity+body': '果酸饱满',
  };
  if (sortedAxes.length === 1) return singleMap[sortedAxes[0].key] || '';
  const [a1, a2, a3] = sortedAxes;
  const pairKey = [a1.key, a2.key].sort().join('+');
  const pairLabel = pairMap[pairKey];
  if (a3 && a3.v >= 3.6 && a1.v - a3.v <= 0.6) {
    const topPairKey = [a1.key, a3.key].sort().join('+');
    if (pairMap[topPairKey] && singleMap[a2.key]) {
      return `${pairMap[topPairKey]} · ${singleMap[a2.key]}`;
    }
  }
  if (pairLabel && a2.v >= 3.5 && a1.v - a2.v <= 0.6) {
    return `${pairLabel} · ${singleMap[a2.key] || ''}`.replace(/\s*·\s*$/, '');
  }
  const s1 = singleMap[a1.key] || '';
  const s2 = (a2.v >= 3.5 && singleMap[a2.key]) ? singleMap[a2.key] : '';
  return s2 && s2 !== s1 ? `${s1} · ${s2}` : s1;
}

function drawPosterSensoryRadar(ctx, x, y, w, h, summary, font) {
  if (!summary || !summary.radar) return;
  const serif = 'Georgia,"Songti SC","Noto Serif SC",serif';
  const leadKey = summary.colors && summary.colors[0] ? summary.colors[0].key : '';
  const accent = (SENSORY_COLOR_MAP[leadKey] && SENSORY_COLOR_MAP[leadKey].hex) || '#1f4d3a';

  // Soft card frame
  ctx.save();
  _posterRoundRectPath(ctx, x, y, w, h, 14);
  ctx.fillStyle = '#f8f6ef'; ctx.fill();
  ctx.strokeStyle = '#e2e0d4'; ctx.lineWidth = 1.5; ctx.stroke();

  // Left: compact 5D radar chart
  const cx = x + 104, cy = y + h / 2 + 4, maxR = 48;
  for (let lv = 1; lv <= 5; lv++) {
    const r = (maxR * lv) / 5;
    ctx.beginPath();
    for (let i = 0; i < 5; i++) {
      const [px, py] = _radarPt(cx, cy, r, i);
      if (i === 0) ctx.moveTo(px, py); else ctx.lineTo(px, py);
    }
    ctx.closePath();
    ctx.strokeStyle = lv === 5 ? '#c0c9c2' : '#dfe3db';
    ctx.lineWidth = lv === 5 ? 1.1 : 0.85;
    ctx.stroke();
  }
  for (let i = 0; i < 5; i++) {
    const [px, py] = _radarPt(cx, cy, maxR, i);
    ctx.beginPath(); ctx.moveTo(cx, cy); ctx.lineTo(px, py);
    ctx.strokeStyle = '#dfe2d7'; ctx.lineWidth = 0.9; ctx.stroke();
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
      ctx.strokeStyle = lColors[idx]; ctx.lineWidth = 2.0;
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
    ctx.fillStyle = accent + '2e'; ctx.fill();
    ctx.strokeStyle = accent; ctx.lineWidth = 2.2; ctx.stroke();
  }

  ctx.font = `600 11.5px ${font}`;
  ctx.fillStyle = '#495243';
  ctx.textBaseline = 'middle';
  SENSORY_AXES.forEach((a, i) => {
    const [lx, ly] = _radarPt(cx, cy, maxR + 16, i);
    ctx.textAlign = i === 0 ? 'center' : (i === 1 || i === 2 ? 'left' : 'right');
    const ox = i === 1 || i === 2 ? lx - 3 : (i === 3 || i === 4 ? lx + 3 : lx);
    ctx.fillText(a.label, ox, ly);
  });
  ctx.textAlign = 'left';

  // Right: composite mean score, standout flavor pill, colors/notes & highlighted axis chips
  const rx = x + 214, rw = w - 230;
  let ry = y + 14;

  const axisVals = SENSORY_AXES
    .map(a => ({...a, v: Number(summary.radar[a.key])}))
    .filter(a => Number.isFinite(a.v) && a.v > 0);
  const meanScore = axisVals.length
    ? (axisVals.reduce((acc, a) => acc + a.v, 0) / axisVals.length)
    : 0;
  const sortedAxes = axisVals.slice().sort((a, b) => b.v - a.v);
  const topKeys = new Set(sortedAxes.slice(0, 2).map(a => a.key));
  const standout = _posterStandoutLabel(sortedAxes);
  const tasterCount = Math.max(1, Number(summary.count) || layers.length || 1);

  // Row 1: Prominent composite score (X.X / 5.0 · N 人共饮)
  ctx.textBaseline = 'alphabetic';
  const scoreTxt = meanScore > 0 ? meanScore.toFixed(1) : '—';
  ctx.font = `700 32px ${serif}`;
  ctx.fillStyle = '#023625';
  ctx.fillText(scoreTxt, rx, ry + 26);
  const scoreW = ctx.measureText(scoreTxt).width;
  ctx.font = `500 13.5px ${font}`;
  ctx.fillStyle = '#535c4e';
  ctx.fillText(` / 5.0 · ${tasterCount} 人共饮`, rx + scoreW + 4, ry + 24);
  ry += 34;

  // Row 2: Standout flavor pill (deep forest green) + optional multi-taster dot legend
  ctx.textBaseline = 'top';
  if (standout) {
    ctx.font = `600 12px ${font}`;
    const stW = ctx.measureText(standout).width + 20;
    _posterRoundRectPath(ctx, rx, ry, Math.min(stW, rw), 22, 11);
    ctx.fillStyle = '#1f4d3a'; ctx.fill();
    ctx.fillStyle = '#ffffff'; ctx.textBaseline = 'middle';
    ctx.fillText(standout, rx + 10, ry + 11.5);
    ctx.textBaseline = 'top';
    ry += 28;
  }

  if (layers.length >= 2) {
    const lColors = _resolveLayerColors(layers, accent);
    let lx = rx;
    ctx.font = `600 11.5px ${font}`;
    for (let i = 0; i < Math.min(layers.length, 4); i++) {
      const name = String(layers[i].label || `咖友${i + 1}`).slice(0, 8);
      const tw = ctx.measureText(name).width + 18;
      if (lx + tw > rx + rw) break;
      ctx.beginPath(); ctx.arc(lx + 4.5, ry + 7, 3.5, 0, Math.PI * 2);
      ctx.fillStyle = lColors[i]; ctx.fill();
      ctx.fillStyle = '#495243'; ctx.textBaseline = 'middle';
      ctx.fillText(name, lx + 12, ry + 7.5);
      lx += tw + 6;
    }
    ctx.textBaseline = 'top';
    ry += 20;
  }

  // Row 3: Color badges + fruit note pills (combined cleanly on one row)
  const hasColors = Boolean(summary.colors && summary.colors.length);
  const hasNotes = Boolean(summary.notes && summary.notes.length);
  if (hasColors || hasNotes) {
    let px = rx;
    if (hasColors) {
      ctx.font = `600 12px ${font}`;
      for (const c of summary.colors.slice(0, 2)) {
        const def = SENSORY_COLOR_MAP[c.key];
        if (!def) continue;
        const lbl = def.tag;
        const tw = ctx.measureText(lbl).width + 24;
        if (px + tw > rx + rw) break;
        _posterRoundRectPath(ctx, px, ry, tw, 22, 11);
        ctx.fillStyle = '#ffffff'; ctx.fill();
        ctx.strokeStyle = def.hex + '88'; ctx.lineWidth = 1.1; ctx.stroke();
        ctx.beginPath(); ctx.arc(px + 10, ry + 11, 4, 0, Math.PI * 2);
        ctx.fillStyle = def.hex; ctx.fill();
        ctx.fillStyle = '#333a2f'; ctx.textBaseline = 'middle';
        ctx.fillText(lbl, px + 18, ry + 11.5);
        px += tw + 6;
      }
    }
    if (hasNotes) {
      ctx.font = `500 12px ${font}`;
      for (const n of summary.notes.slice(0, 5)) {
        const tw = ctx.measureText(n.name).width + 16;
        if (px + tw > rx + rw) break;
        _posterRoundRectPath(ctx, px, ry, tw, 22, 11);
        ctx.fillStyle = '#e5ede7'; ctx.fill();
        ctx.fillStyle = '#1f4d3a'; ctx.textBaseline = 'middle';
        ctx.fillText(n.name, px + 8, ry + 11.5);
        px += tw + 6;
      }
    }
    ctx.textBaseline = 'top';
    ry += 28;
  }

  // Row 4: Compact axis chips highlighting top 1-2 scores
  if (axisVals.length) {
    let ax = rx;
    const chipY = Math.min(ry, y + h - 32);
    for (const a of axisVals) {
      const isTop = topKeys.has(a.key);
      const chipTxt = `${a.label} ${Number(a.v).toFixed(1).replace(/\.0$/, '')}`;
      ctx.font = isTop ? `600 12px ${font}` : `500 12px ${font}`;
      const cw = ctx.measureText(chipTxt).width + 16;
      if (ax + cw > rx + rw) break;
      _posterRoundRectPath(ctx, ax, chipY, cw, 22, 6);
      ctx.fillStyle = isTop ? '#edf2ec' : '#f0eee8';
      ctx.fill();
      ctx.strokeStyle = isTop ? '#b5c8bc' : '#dcdad0';
      ctx.lineWidth = 1;
      ctx.stroke();
      ctx.fillStyle = isTop ? '#1f4d3a' : '#495243';
      ctx.textBaseline = 'middle';
      ctx.fillText(chipTxt, ax + 8, chipY + 11.5);
      ax += cw + 6;
    }
  }
  ctx.restore();
}

function initSensoryUI() {
  _renderSensoryComposer();
}

if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', initSensoryUI, {once: true});
else queueMicrotask(initSensoryUI);
