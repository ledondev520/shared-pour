'use strict';

// Minimal ISO/IEC 18004 QR Code encoder (Byte mode, EC Level M, Versions 1..9, up to 180 UTF-8 bytes)
const _QR_SPEC_M = [
  null,
  {size: 21, total: 26, g1: 1, d1: 16, g2: 0, d2: 0, ecPer: 10, align: []},
  {size: 25, total: 44, g1: 1, d1: 28, g2: 0, d2: 0, ecPer: 16, align: [6, 18]},
  {size: 29, total: 70, g1: 1, d1: 44, g2: 0, d2: 0, ecPer: 26, align: [6, 22]},
  {size: 33, total: 100, g1: 2, d1: 32, g2: 0, d2: 0, ecPer: 18, align: [6, 26]},
  {size: 37, total: 134, g1: 2, d1: 43, g2: 0, d2: 0, ecPer: 24, align: [6, 30]},
  {size: 41, total: 172, g1: 4, d1: 27, g2: 0, d2: 0, ecPer: 16, align: [6, 34]},
  {size: 45, total: 196, g1: 4, d1: 31, g2: 0, d2: 0, ecPer: 18, align: [6, 22, 38]},
  {size: 49, total: 242, g1: 2, d1: 38, g2: 2, d2: 39, ecPer: 22, align: [6, 24, 42]},
  {size: 53, total: 292, g1: 3, d1: 36, g2: 2, d2: 37, ecPer: 22, align: [6, 26, 46]},
];

function _versionBits(ver) {
  let rem = ver << 12;
  for (let i = 17; i >= 12; i--) {
    if ((rem >> i) & 1) rem ^= 0x1f25 << (i - 12);
  }
  return (ver << 12) | rem;
}

const _GF_EXP = new Uint8Array(512);
const _GF_LOG = new Uint8Array(256);
(function initGf() {
  let x = 1;
  for (let i = 0; i < 255; i++) {
    _GF_EXP[i] = x;
    _GF_LOG[x] = i;
    x = (x << 1) ^ (x & 0x80 ? 0x11d : 0);
  }
  for (let i = 255; i < 512; i++) _GF_EXP[i] = _GF_EXP[i - 255];
})();

function _gfMul(a, b) {
  return (a === 0 || b === 0) ? 0 : _GF_EXP[_GF_LOG[a] + _GF_LOG[b]];
}

function _rsRemainder(data, ecLen) {
  let gen = [1];
  for (let i = 0; i < ecLen; i++) {
    const next = new Array(gen.length + 1).fill(0);
    const root = _GF_EXP[i];
    for (let j = 0; j < gen.length; j++) {
      next[j] ^= gen[j];
      next[j + 1] ^= _gfMul(gen[j], root);
    }
    gen = next;
  }
  const rem = new Uint8Array(ecLen);
  for (let i = 0; i < data.length; i++) {
    const factor = data[i] ^ rem[0];
    for (let j = 0; j < ecLen - 1; j++) rem[j] = rem[j + 1] ^ _gfMul(gen[j + 1], factor);
    rem[ecLen - 1] = _gfMul(gen[ecLen], factor);
  }
  return rem;
}

function _maskPred(mask, r, c) {
  switch (mask) {
    case 0: return (r + c) % 2 === 0;
    case 1: return r % 2 === 0;
    case 2: return c % 3 === 0;
    case 3: return (r + c) % 3 === 0;
    case 4: return (Math.floor(r / 2) + Math.floor(c / 3)) % 2 === 0;
    case 5: return ((r * c) % 2) + ((r * c) % 3) === 0;
    case 6: return (((r * c) % 2) + ((r * c) % 3)) % 2 === 0;
    default: return (((r + c) % 2) + ((r * c) % 3)) % 2 === 0;
  }
}

function _formatBitsM(mask) {
  const data5 = mask & 7; // EC Level M = 0b00
  let rem = data5 << 10;
  for (let i = 14; i >= 10; i--) {
    if ((rem >> i) & 1) rem ^= 0x537 << (i - 10);
  }
  return ((data5 << 10) | rem) ^ 0x5412;
}

function _applyFormat(m, size, mask) {
  const fmt = _formatBitsM(mask);
  const bit = idx => ((fmt >> idx) & 1) === 1;
  const tl = [
    [8, 0], [8, 1], [8, 2], [8, 3], [8, 4], [8, 5], [8, 7], [8, 8],
    [7, 8], [5, 8], [4, 8], [3, 8], [2, 8], [1, 8], [0, 8],
  ];
  const br = [
    [size - 1, 8], [size - 2, 8], [size - 3, 8], [size - 4, 8],
    [size - 5, 8], [size - 6, 8], [size - 7, 8],
    [8, size - 8], [8, size - 7], [8, size - 6], [8, size - 5],
    [8, size - 4], [8, size - 3], [8, size - 2], [8, size - 1],
  ];
  for (let i = 0; i < 15; i++) {
    const v = bit(14 - i);
    m[tl[i][0]][tl[i][1]] = v;
    m[br[i][0]][br[i][1]] = v;
  }
}

function _qrPenalty(m, size) {
  let score = 0;
  for (let r = 0; r < size; r++) {
    let runR = 1, runC = 1;
    for (let c = 1; c < size; c++) {
      if (m[r][c] === m[r][c - 1]) { runR++; if (runR === 5) score += 3; else if (runR > 5) score += 1; } else runR = 1;
      if (m[c][r] === m[c - 1][r]) { runC++; if (runC === 5) score += 3; else if (runC > 5) score += 1; } else runC = 1;
    }
  }
  for (let r = 0; r < size - 1; r++) {
    for (let c = 0; c < size - 1; c++) {
      const v = m[r][c];
      if (v === m[r][c + 1] && v === m[r + 1][c] && v === m[r + 1][c + 1]) score += 3;
    }
  }
  let dark = 0;
  for (let r = 0; r < size; r++) for (let c = 0; c < size; c++) if (m[r][c]) dark++;
  const pct = (dark * 100) / (size * size);
  score += Math.floor(Math.abs(pct - 50) / 5) * 10;
  return score;
}

const _qrCache = new Map();

function makeQrMatrix(text) {
  let key = String(text || '');
  if (_qrCache.has(key)) return _qrCache.get(key);
  let bytes = new TextEncoder().encode(key);
  const maxCap = _QR_SPEC_M[_QR_SPEC_M.length - 1];
  const maxBytes = maxCap.g1 * maxCap.d1 + maxCap.g2 * maxCap.d2 - 2;
  if (bytes.length > maxBytes && key.includes('#')) {
    key = key.split('#')[0];
    bytes = new TextEncoder().encode(key);
  }
  let ver = 0;
  for (let v = 1; v < _QR_SPEC_M.length; v++) {
    const s = _QR_SPEC_M[v];
    const cap = s.g1 * s.d1 + s.g2 * s.d2 - 2;
    if (bytes.length <= cap) { ver = v; break; }
  }
  if (!ver) throw new Error('二维码内容过长');
  const spec = _QR_SPEC_M[ver];
  const totalData = spec.g1 * spec.d1 + spec.g2 * spec.d2;

  const bits = [];
  const pushBits = (val, n) => { for (let i = n - 1; i >= 0; i--) bits.push((val >> i) & 1); };
  pushBits(0b0100, 4);
  pushBits(bytes.length, 8);
  for (const b of bytes) pushBits(b, 8);
  const maxBits = totalData * 8;
  for (let i = 0; i < 4 && bits.length < maxBits; i++) bits.push(0);
  while (bits.length % 8 !== 0) bits.push(0);
  const dataBytes = [];
  for (let i = 0; i < bits.length; i += 8) {
    let v = 0;
    for (let j = 0; j < 8; j++) v = (v << 1) | bits[i + j];
    dataBytes.push(v);
  }
  let padIdx = 0;
  while (dataBytes.length < totalData) dataBytes.push(padIdx++ % 2 === 0 ? 0xec : 0x11);

  const dBlocks = [], eBlocks = [];
  let offset = 0;
  for (let b = 0; b < spec.g1; b++) {
    const slice = dataBytes.slice(offset, offset + spec.d1);
    offset += spec.d1;
    dBlocks.push(slice);
    eBlocks.push(_rsRemainder(slice, spec.ecPer));
  }
  for (let b = 0; b < spec.g2; b++) {
    const slice = dataBytes.slice(offset, offset + spec.d2);
    offset += spec.d2;
    dBlocks.push(slice);
    eBlocks.push(_rsRemainder(slice, spec.ecPer));
  }
  const codewords = [];
  const maxDataLen = Math.max(spec.d1, spec.d2);
  for (let i = 0; i < maxDataLen; i++) {
    for (let b = 0; b < dBlocks.length; b++) {
      if (i < dBlocks[b].length) codewords.push(dBlocks[b][i]);
    }
  }
  for (let i = 0; i < spec.ecPer; i++) {
    for (let b = 0; b < eBlocks.length; b++) codewords.push(eBlocks[b][i]);
  }

  const size = spec.size;
  const base = Array.from({length: size}, () => new Array(size).fill(false));
  const isFunc = Array.from({length: size}, () => new Array(size).fill(false));
  const setFn = (r, c, v) => {
    if (r < 0 || c < 0 || r >= size || c >= size) return;
    base[r][c] = Boolean(v);
    isFunc[r][c] = true;
  };
  const finder = (r0, c0) => {
    for (let dr = -1; dr <= 7; dr++) {
      for (let dc = -1; dc <= 7; dc++) {
        const dark = dr >= 0 && dr <= 6 && dc >= 0 && dc <= 6 && (
          dr === 0 || dr === 6 || dc === 0 || dc === 6 || (dr >= 2 && dr <= 4 && dc >= 2 && dc <= 4)
        );
        setFn(r0 + dr, c0 + dc, dark);
      }
    }
  };
  finder(0, 0);
  finder(0, size - 7);
  finder(size - 7, 0);
  if (spec.align.length) {
    for (const ar of spec.align) {
      for (const ac of spec.align) {
        if ((ar < 9 && ac < 9) || (ar < 9 && ac > size - 10) || (ar > size - 10 && ac < 9)) continue;
        for (let dr = -2; dr <= 2; dr++) {
          for (let dc = -2; dc <= 2; dc++) {
            setFn(ar + dr, ac + dc, Math.max(Math.abs(dr), Math.abs(dc)) !== 1);
          }
        }
      }
    }
  }
  if (ver >= 7) {
    const vbits = _versionBits(ver);
    for (let i = 0; i < 18; i++) {
      const bit = ((vbits >> i) & 1) === 1;
      const r = Math.floor(i / 3);
      const c = size - 11 + (i % 3);
      setFn(r, c, bit);
      setFn(c, r, bit);
    }
  }
  for (let i = 8; i < size - 8; i++) {
    setFn(6, i, i % 2 === 0);
    setFn(i, 6, i % 2 === 0);
  }
  for (let i = 0; i <= 8; i++) {
    if (!isFunc[8][i]) setFn(8, i, false);
    if (!isFunc[i][8]) setFn(i, 8, false);
    if (i < 8) {
      setFn(8, size - 1 - i, false);
      setFn(size - 1 - i, 8, false);
    }
  }
  setFn(size - 8, 8, true);

  let bitIdx = 0;
  const totalBits = codewords.length * 8;
  let upward = true;
  for (let col = size - 1; col >= 1; col -= 2) {
    if (col === 6) col = 5;
    for (let step = 0; step < size; step++) {
      const r = upward ? size - 1 - step : step;
      for (let dc = 0; dc < 2; dc++) {
        const c = col - dc;
        if (isFunc[r][c]) continue;
        let bit = false;
        if (bitIdx < totalBits) {
          bit = ((codewords[bitIdx >> 3] >> (7 - (bitIdx & 7))) & 1) === 1;
          bitIdx++;
        }
        base[r][c] = bit;
      }
    }
    upward = !upward;
  }

  let best = null, bestScore = Infinity;
  for (let mask = 0; mask < 8; mask++) {
    const cand = base.map((row, r) => row.map((v, c) => isFunc[r][c] ? v : (v !== _maskPred(mask, r, c))));
    _applyFormat(cand, size, mask);
    const sc = _qrPenalty(cand, size);
    if (sc < bestScore) { bestScore = sc; best = cand; }
  }
  const out = {size, modules: best};
  if (_qrCache.size >= 16) _qrCache.delete(_qrCache.keys().next().value);
  _qrCache.set(key, out);
  return out;
}

function brewShareUrl(brewId) {
  return `${location.origin}${location.pathname}?brew=${encodeURIComponent(String(brewId))}#tasting`;
}

const _imgCache = new Map();
let _measureCtx = null;
function _create2dCanvas(w, h) {
  if (typeof OffscreenCanvas !== 'undefined') {
    try {
      const oc = new OffscreenCanvas(w, h);
      const octx = oc.getContext('2d');
      if (octx) return {canvas: oc, ctx: octx};
    } catch {}
  }
  const el = document.createElement('canvas');
  el.width = w; el.height = h;
  const ctx = el.getContext('2d');
  if (!ctx) throw new Error('当前浏览器暂不支持绘制分享图卡');
  return {canvas: el, ctx};
}

function _getMeasureCtx() {
  if (_measureCtx) return _measureCtx;
  _measureCtx = _create2dCanvas(1, 1).ctx;
  return _measureCtx;
}

function _posterArtUrl(bInfo) {
  if (!bInfo) return '';
  if (bInfo.has_art) return bInfo.art_url || `./api/beans/${bInfo.id}/art${bInfo.updated_ms ? `?v=${bInfo.updated_ms}` : ''}`;
  if (bInfo.has_image) return bInfo.image_url || `./api/beans/${bInfo.id}/image${bInfo.updated_ms ? `?v=${bInfo.updated_ms}` : ''}`;
  return '';
}

function _loadPosterImage(url) {
  if (!url) return Promise.resolve(null);
  if (_imgCache.has(url)) return _imgCache.get(url);
  const p = new Promise(resolve => {
    const img = new Image();
    img.decoding = 'async';
    const timer = setTimeout(() => { _imgCache.delete(url); resolve(null); }, 6000);
    const done = () => { clearTimeout(timer); resolve(img); };
    img.onload = () => {
      if (typeof img.decode === 'function') img.decode().then(done, done);
      else done();
    };
    img.onerror = () => { clearTimeout(timer); _imgCache.delete(url); resolve(null); };
    img.src = url;
  });
  if (_imgCache.size >= 8) _imgCache.delete(_imgCache.keys().next().value);
  _imgCache.set(url, p);
  return p;
}

function warmSharePosterImage(bean) {
  const url = _posterArtUrl(bean);
  if (url) _loadPosterImage(url);
}

function _roundRect(ctx, x, y, w, h, r) {
  const rr = Math.min(r, w / 2, h / 2);
  ctx.beginPath(); ctx.moveTo(x + rr, y);
  ctx.arcTo(x + w, y, x + w, y + h, rr); ctx.arcTo(x + w, y + h, x, y + h, rr);
  ctx.arcTo(x, y + h, x, y, rr); ctx.arcTo(x, y, x + w, y, rr);
  ctx.closePath();
}

function _wrapText(ctx, text, maxW, maxLines) {
  const clean = String(text || '').replace(/\s+/g, ' ').trim();
  if (!clean) return [];
  const tokens = clean.match(/[A-Za-z0-9._:/°%+-]+|./g) || [];
  const lines = [];
  let cur = '';
  for (const tk of tokens) {
    const next = cur + tk;
    if (ctx.measureText(next).width <= maxW || !cur) {
      cur = next;
    } else {
      lines.push(cur.trim());
      cur = tk.trimStart();
      if (maxLines && lines.length >= maxLines) break;
    }
  }
  if (cur && (!maxLines || lines.length < maxLines)) lines.push(cur.trim());
  if (maxLines && lines.length === maxLines && tokens.length) {
    const joined = lines.join('');
    if (joined.length < clean.replace(/\s/g, '').length) {
      let last = lines[maxLines - 1];
      while (last.length > 1 && ctx.measureText(last + '...').width > maxW) last = last.slice(0, -1);
      lines[maxLines - 1] = last + '...';
    }
  }
  return lines;
}

function _drawMiniCurve(ctx, x, y, w, h, brew, ghost) {
  _roundRect(ctx, x, y, w, h, 14);
  ctx.fillStyle = '#f8f7f1'; ctx.fill();
  ctx.strokeStyle = '#e4e2d8'; ctx.lineWidth = 1.5; ctx.stroke();

  const pts = (brew.points || []).filter(p => p.w != null);
  const padL = 42, padR = 14, padT = 20, padB = 24, cw = w - padL - padR, ch = h - padT - padB;
  const gVals = (ghost || []).map(g => g.v);
  const rawMax = Math.max(10, ...pts.map(p => p.w / 100), ...gVals);
  const vmax = Math.ceil((rawMax * 1.1) / 50) * 50;
  const xmax = Math.max(1000, brew.duration_ms || 0, ghost && ghost.length ? ghost[ghost.length - 1].t * 1000 : 0);
  const px = t => x + padL + (cw * t) / xmax;
  const py = v => y + padT + ch - (ch * v) / vmax;

  ctx.save();
  ctx.font = '500 10.5px -apple-system,BlinkMacSystemFont,"PingFang SC",sans-serif';
  ctx.fillStyle = '#8b9484';
  ctx.textBaseline = 'middle';
  ctx.strokeStyle = '#e7e6de'; ctx.lineWidth = 1; ctx.setLineDash([4, 4]);
  for (const frac of [0.5, 1]) {
    const gv = Math.round(vmax * frac);
    const gy = py(gv);
    ctx.beginPath(); ctx.moveTo(x + padL, gy); ctx.lineTo(x + w - padR, gy); ctx.stroke();
    const lbl = `${gv}g`;
    ctx.fillText(lbl, x + padL - 6 - ctx.measureText(lbl).width, gy);
  }
  ctx.setLineDash([]);
  ctx.restore();

  if (pts.length > 1) {
    ctx.save();
    const baseLine = y + padT + ch;
    const areaGrad = ctx.createLinearGradient(0, y + padT, 0, baseLine);
    areaGrad.addColorStop(0, 'rgba(56, 91, 67, 0.16)');
    areaGrad.addColorStop(1, 'rgba(56, 91, 67, 0.01)');
    ctx.beginPath();
    ctx.moveTo(px(pts[0].t), baseLine);
    for (const p of pts) ctx.lineTo(px(p.t), py(p.w / 100));
    ctx.lineTo(px(pts[pts.length - 1].t), baseLine);
    ctx.closePath();
    ctx.fillStyle = areaGrad;
    ctx.fill();
    ctx.restore();
  }

  if (ghost && ghost.length > 1) {
    ctx.save(); ctx.strokeStyle = '#c27d38'; ctx.lineWidth = 2.2; ctx.setLineDash([6, 4]); ctx.beginPath();
    ghost.forEach((g, idx) => { const gx = px(g.t * 1000), gy = py(g.v); if (idx === 0) ctx.moveTo(gx, gy); else ctx.lineTo(gx, gy); });
    ctx.stroke(); ctx.setLineDash([]); ctx.restore();
  }
  if (pts.length > 1) {
    ctx.save(); ctx.strokeStyle = '#385b43'; ctx.lineWidth = 2.8; ctx.lineJoin = 'round'; ctx.lineCap = 'round'; ctx.beginPath();
    let prev = null;
    for (const p of pts) {
      const cx = px(p.t), cy = py(p.w / 100);
      if (!prev || p.gap) ctx.moveTo(cx, cy); else ctx.lineTo(cx, cy);
      prev = p;
    }
    ctx.stroke();
    if (prev) { ctx.fillStyle = '#385b43'; ctx.beginPath(); ctx.arc(px(prev.t), py(prev.w / 100), 4, 0, Math.PI * 2); ctx.fill(); }
    ctx.restore();
  }
  ctx.save();
  ctx.font = '500 11.5px -apple-system,BlinkMacSystemFont,"PingFang SC",sans-serif';
  ctx.fillStyle = '#737c6d'; ctx.textBaseline = 'alphabetic';
  ctx.fillText('注水曲线 · 0:00', x + padL, y + h - 7);
  const endLbl = duration(xmax);
  ctx.fillText(endLbl, x + w - padR - ctx.measureText(endLbl).width, y + h - 7);
  if (ghost && ghost.length) {
    const lbl = '虚线为建议轨迹';
    ctx.fillStyle = '#a36222';
    ctx.fillText(lbl, x + w - padR - ctx.measureText(lbl).width, y + 14);
  }
  ctx.restore();
}

function _computeCurveFacts(brew, bInfo, tlLen) {
  const facts = [];
  if (bInfo?.origin) facts.push(`产地 ${bInfo.origin}${bInfo.variety ? ` · ${bInfo.variety}` : ''}`);
  else if (bInfo?.roaster) facts.push(`烘焙 ${bInfo.roaster}`);
  if (bInfo?.roast_date) {
    const shortD = String(bInfo.roast_date).replace(/^20(\d\d)[-/]/, '$1/').replace(/-/g, '/');
    facts.push(`烘 ${shortD}${bInfo.freshness_label ? `（${bInfo.freshness_label}）` : ''}`);
  }
  const pts = (brew.points || []).filter(p => p.w != null);
  let peakFlow = 0;
  for (let i = 0; i < pts.length; i++) {
    const p = pts[i];
    if (p.f != null && Number.isFinite(p.f)) {
      const fv = p.f / 100;
      if (fv > peakFlow && fv < 25) peakFlow = fv;
    } else if (i > 0 && !p.gap) {
      const dt = (p.t - pts[i - 1].t) / 1000;
      if (dt >= 0.4 && dt <= 6) {
        const fv = ((p.w - pts[i - 1].w) / 100) / dt;
        if (fv > peakFlow && fv < 25) peakFlow = fv;
      }
    }
  }
  if (peakFlow >= 1) facts.push(`峰值 ${peakFlow.toFixed(1)}g/s`);
  if (brew.final_cg && brew.duration_ms > 5000) {
    const avg = (brew.final_cg / 100) / (brew.duration_ms / 1000);
    if (avg > 0.2) facts.push(`均速 ${avg.toFixed(1)}g/s`);
  }
  if (tlLen >= 2) facts.push(`建议 ${tlLen} 段`);
  return facts;
}

function _rhythmScoreItems(review) {
  const tr = review?.triage;
  if (!tr || typeof tr !== 'object') return [];
  const defs = [
    ['bloom_score', '闷蒸'],
    ['flow_stability', '稳流'],
    ['finish_cleanliness', '收尾'],
  ];
  const out = [];
  for (const [k, label] of defs) {
    const v = Number(tr[k]);
    if (Number.isFinite(v) && v >= 1 && v <= 5) {
      const score = Math.round(v * 10) / 10;
      const tone = score >= 4 ? {bar: '#385b43', fg: '#274832', tag: '出色'}
        : (score >= 3 ? {bar: '#c27d38', fg: '#8f5519', tag: '稳定'}
        : {bar: '#b5563e', fg: '#8c3b27', tag: '偏弱'});
      out.push({label, score, tone});
    }
  }
  return out;
}

function _drawBrandIcon(ctx, x, y, s) {
  ctx.save(); ctx.translate(x, y); ctx.scale(s / 28, s / 28);
  ctx.strokeStyle = '#2f523b'; ctx.lineWidth = 2.1; ctx.lineCap = 'round'; ctx.lineJoin = 'round';
  ctx.beginPath();
  ctx.moveTo(4, 15.5); ctx.lineTo(13.5, 15.5); ctx.lineTo(15.5, 22.5);
  ctx.quadraticCurveTo(15.5, 24, 14, 24); ctx.lineTo(5.5, 24);
  ctx.quadraticCurveTo(4, 24, 4, 22.5); ctx.closePath(); ctx.stroke();
  ctx.beginPath(); ctx.moveTo(5.5, 15.5); ctx.lineTo(6.5, 9.5); ctx.lineTo(11, 9.5); ctx.lineTo(12, 15.5); ctx.stroke();
  ctx.beginPath();
  ctx.moveTo(15, 18); ctx.lineTo(22.5, 18); ctx.lineTo(21.5, 22.5);
  ctx.quadraticCurveTo(21.3, 24, 19.8, 24); ctx.lineTo(17.2, 24);
  ctx.quadraticCurveTo(15.8, 24, 15.5, 22.5); ctx.closePath(); ctx.stroke();
  ctx.restore();
}

function _drawQr(ctx, matrix, x, y, boxSize) {
  const quiet = 4, total = matrix.size + quiet * 2, cell = Math.floor(boxSize / total), drawSize = cell * total;
  const ox = x + Math.floor((boxSize - drawSize) / 2), oy = y + Math.floor((boxSize - drawSize) / 2);
  _roundRect(ctx, x, y, boxSize, boxSize, 14);
  ctx.fillStyle = '#ffffff'; ctx.fill();
  ctx.strokeStyle = '#dedbd0'; ctx.lineWidth = 1.5; ctx.stroke();
  ctx.fillStyle = '#1b211a';
  for (let r = 0; r < matrix.size; r++) for (let c = 0; c < matrix.size; c++) {
    if (matrix.modules[r][c]) ctx.fillRect(ox + (c + quiet) * cell, oy + (r + quiet) * cell, cell, cell);
  }
}

function _drawSparkIcon(ctx, cx, cy, r, color) {
  ctx.save(); ctx.fillStyle = color; ctx.beginPath(); ctx.moveTo(cx, cy - r);
  ctx.quadraticCurveTo(cx, cy, cx + r, cy); ctx.quadraticCurveTo(cx, cy, cx, cy + r);
  ctx.quadraticCurveTo(cx, cy, cx - r, cy); ctx.quadraticCurveTo(cx, cy, cx, cy - r);
  ctx.closePath(); ctx.fill(); ctx.restore();
}

function _drawArrowBadge(ctx, cx, cy, r, color) {
  ctx.save(); ctx.strokeStyle = color; ctx.lineWidth = 2; ctx.lineCap = 'round'; ctx.lineJoin = 'round';
  ctx.beginPath(); ctx.moveTo(cx - r * 0.48, cy); ctx.lineTo(cx + r * 0.48, cy);
  ctx.moveTo(cx + r * 0.08, cy - r * 0.42); ctx.lineTo(cx + r * 0.48, cy); ctx.lineTo(cx + r * 0.08, cy + r * 0.42);
  ctx.stroke(); ctx.restore();
}

function _drawPill(ctx, x, y, h, text, bg, fg, stroke, padX = 10) {
  const tw = ctx.measureText(text).width + padX * 2;
  _roundRect(ctx, x, y, tw, h, h / 2);
  ctx.fillStyle = bg; ctx.fill();
  if (stroke) { ctx.strokeStyle = stroke; ctx.lineWidth = 1; ctx.stroke(); }
  ctx.save(); ctx.fillStyle = fg; ctx.textBaseline = 'middle';
  ctx.fillText(text, x + padX, y + h / 2 + 0.5); ctx.restore();
  return tw;
}

function _beanOriginTile(bInfo, titleName) {
  if (bInfo?.origin) {
    const lbl = bInfo.variety ? `产地 · ${bInfo.variety}` : '产地';
    return [lbl, bInfo.origin];
  }
  if (bInfo?.roaster) return ['烘焙商', bInfo.roaster];
  if (bInfo?.variety) return ['豆种', bInfo.variety];
  if (bInfo?.roast_date) return ['烘焙日期', bInfo.roast_date];
  if (bInfo?.notes) {
    const first = bInfo.notes.split(/[·/｜|、，,]+/).map(s => s.trim()).filter(Boolean).slice(0, 2).join(' · ');
    if (first) return ['风味笔记', first];
  }
  return ['豆名', titleName];
}

function _parseParamChips(paramsStr, tlLen, brew) {
  const chips = [];
  if (paramsStr) {
    const parts = String(paramsStr).split(/[、，,·/｜|]+/).map(s => s.replace(/（[^）]*）|\([^)]*\)/g, '').trim()).filter(Boolean);
    for (const p of parts) {
      if (p.length <= 12 && !chips.includes(p)) chips.push(p);
      if (chips.length >= 5) break;
    }
  }
  if (!chips.length) {
    if (brew.dose_g) chips.push(`${brew.dose_g}g 粉`);
    if (brew.final_cg) chips.push(`${(brew.final_cg / 100).toFixed(0)}g 水`);
    if (tlLen >= 2) chips.push(`${tlLen}段注水`);
    if (brew.temp_c) chips.push(`${brew.temp_c}°C`);
  }
  return chips;
}

function _posterFlavorBadge(sensSummary, flavorTags, bInfo) {
  const radar = sensSummary && sensSummary.radar;
  if (radar && typeof radar === 'object') {
    const keys = [
      ['aroma', '香气'], ['acidity', '酸质'], ['sweetness', '甜感'],
      ['body', '醇厚'], ['aftertaste', '余韵'],
    ];
    const rated = keys
      .map(([k, lbl]) => ({key: k, label: lbl, v: Number(radar[k])}))
      .filter(item => Number.isFinite(item.v) && item.v > 0);
    if (rated.length) {
      const avg = rated.reduce((s, a) => s + a.v, 0) / rated.length;
      const sorted = rated.slice().sort((a, b) => b.v - a.v);
      const singleMap = {
        aroma: '香气突出', acidity: '酸质清亮', sweetness: '甜感饱满',
        body: '醇厚顺滑', aftertaste: '余韵突出',
      };
      const pairMap = {
        'acidity+aroma': '香酸清亮', 'aroma+sweetness': '香甜饱满',
        'aftertaste+aroma': '花香悠长', 'acidity+sweetness': '酸甜平衡',
        'acidity+aftertaste': '酸亮回甘', 'aftertaste+sweetness': '甜润回甘',
        'body+sweetness': '醇甜顺滑', 'aftertaste+body': '醇厚悠长',
        'aroma+body': '醇香浓郁', 'acidity+body': '果酸饱满',
      };
      let standout = singleMap[sorted[0].key] || '';
      if (sorted.length >= 2) {
        const [a1, a2] = sorted;
        const pk = [a1.key, a2.key].sort().join('+');
        if (pairMap[pk] && a2.v >= 3.5 && a1.v - a2.v <= 0.6) standout = pairMap[pk];
        else if (a2.v >= 3.5 && a1.v - a2.v <= 0.6 && singleMap[a2.key]) standout = `${singleMap[a1.key]} · ${singleMap[a2.key]}`;
      }
      return `综合 ${avg.toFixed(1)}/5${standout ? ` · ${standout}` : ''}`;
    }
  }
  const cleanNotes = [];
  if (bInfo?.notes) {
    for (const p of String(bInfo.notes).split(/[、，,·/｜|\s]+/).map(s => s.trim()).filter(Boolean)) {
      if (p.length <= 10 && !cleanNotes.includes(p)) cleanNotes.push(p);
      if (cleanNotes.length >= 3) break;
    }
  }
  if (cleanNotes.length) return cleanNotes.join(' · ');
  return flavorTags.slice(0, 3).join(' · ') || '风味清晰';
}

function _buildPosterTempArc(shareCard, bInfo, sensSummary) {
  const raw = Array.isArray(shareCard?.temp_arc) ? shareCard.temp_arc : [];
  if (raw.length === 3 && raw.every(item => item && String(item.stage || '').trim() && String(item.note || '').trim())) {
    return raw.map(item => ({
      stage: String(item.stage).trim().slice(0, 14),
      note: String(item.note).trim().slice(0, 26),
    }));
  }
  const notes = [];
  const pushNote = s => {
    const t = String(s || '').trim();
    if (t && t.length <= 12 && !notes.includes(t)) notes.push(t);
  };
  if (sensSummary && Array.isArray(sensSummary.notes)) {
    for (const n of sensSummary.notes) pushNote(n?.name);
  }
  if (bInfo?.notes) {
    for (const p of String(bInfo.notes).split(/[、，,·/｜|\s]+/)) pushNote(p);
  }
  const n0 = notes[0] || '花果香';
  const n1 = notes[1] || notes[0] || '果甜';
  const n2 = notes[2] || notes[1] || notes[0] || '回甘';
  return [
    {stage: '热饮 · 65°C+', note: `${n0}香气扬起，入口清亮`},
    {stage: '温热 · 55°C', note: `${n1}甜感舒展，口感圆润`},
    {stage: '放凉 · 45°C', note: `${n2}余韵绵长，酸质柔和`},
  ];
}

function _cleanPosterHeadline(rawHead, titleName) {
  let h = String(rawHead || '').trim();
  if (!h) return '';
  h = h.replace(/^(共饮风味速写|共饮速写|风味冲煮档案)[｜|\s·\-—:：]*/, '').trim();
  if (h.startsWith(titleName)) {
    h = h.slice(titleName.length).replace(/^[｜|\s·\-—:：]+/, '').trim();
  }
  if (!h) return '';
  const compactH = h.replace(/\s+/g, '');
  const compactTitle = String(titleName || '').replace(/\s+/g, '');
  if (compactTitle && (compactTitle.includes(compactH) || compactH.includes(compactTitle))) return '';
  return h;
}

function _cleanPosterConsensus(rawConsensus) {
  const s = String(rawConsensus || '').trim();
  if (!s) return '';
  if (/未留下评语|暂无风味|暂无评价|没有评语|尚未留下|尚无评语|未留评语|无风味共识/.test(s)) return '';
  return s;
}

async function buildSharePosterDataUrl(brew, bean, shareCard) {
  const W = 840, PAD = 34, CARD_X = PAD, CARD_W = W - PAD * 2, IN_X = CARD_X + 36, IN_W = CARD_W - 72;
  const FONT = '-apple-system,BlinkMacSystemFont,"PingFang SC","Hiragino Sans GB","Noto Sans SC",sans-serif';
  const SERIF = 'Georgia,"Songti SC","Noto Serif SC",serif';

  const shareUrl = brewShareUrl(brew.id);
  const qr = makeQrMatrix(shareUrl);
  const bInfo = bean || brew.bean_card || null;
  const heroImg = await _loadPosterImage(_posterArtUrl(bInfo));

  const tl = typeof getCoachingTimeline === 'function' ? getCoachingTimeline(brew.ai_review) : [];
  const ghost = (tl.length && typeof buildGhostSeries === 'function') ? buildGhostSeries(tl, 'w') : [];

  const titleName = brew.bean || bInfo?.name || '手冲记录';
  const flavorTags = [];
  if (bInfo?.roast_level) flavorTags.push(bInfo.roast_level);
  if (bInfo?.process) flavorTags.push(bInfo.process);
  if (bInfo?.notes) {
    const parts = bInfo.notes.split(/[、，,·/｜|\s]+/).map(s => s.trim()).filter(Boolean);
    for (const p of parts) if (flavorTags.length < 5 && !flavorTags.includes(p) && p.length <= 10) flavorTags.push(p);
  }
  const comments = brew.comments || [];
  const tasteCounts = {};
  for (const c of comments) if (c.taste_label) tasteCounts[c.taste_label] = (tasteCounts[c.taste_label] || 0) + 1;
  const tastePills = Object.entries(tasteCounts).slice(0, 4).map(([k, v]) => `${k} ${v}`);

  const curveFacts = _computeCurveFacts(brew, bInfo, tl.length);
  const rhythmItems = _rhythmScoreItems(brew.ai_review);

  const sensSummary = (brew.sensory_summary && brew.sensory_summary.radar)
    ? brew.sensory_summary
    : ((bInfo && bInfo.sensory_summary && bInfo.sensory_summary.radar) ? bInfo.sensory_summary : null);

  const sectionKicker = comments.length ? '共饮风味速写' : '风味冲煮档案';
  const headline = _cleanPosterHeadline(shareCard?.headline, titleName);
  const consensus = _cleanPosterConsensus(shareCard?.consensus);
  const flavorBadge = _posterFlavorBadge(sensSummary, flavorTags, bInfo);
  const tempArc = _buildPosterTempArc(shareCard, bInfo, sensSummary);

  // Prioritize comments with taste tags so actual tasting notes appear before photo-only uploads.
  const quotes = comments
    .filter(c => (c.content || '').trim())
    .slice()
    .sort((a, b) => (b.taste_label ? 1 : 0) - (a.taste_label ? 1 : 0))
    .slice(0, 6);

  // Measure pass
  const mctx = _getMeasureCtx();
  const heroH = heroImg ? 364 : 268;
  const factsRowH = curveFacts.length ? 36 : 0;
  const rhythmRowH = rhythmItems.length ? 64 : 0;
  const telemetryH = (factsRowH ? factsRowH + 10 : 0) + (rhythmRowH ? rhythmRowH + 10 : 0);

  // Compact multi-column tasting tiles (up to 3 tiles per row)
  const qCols = quotes.length >= 3 ? 3 : Math.max(1, quotes.length);
  const qGap = 10;
  const qTileW = quotes.length ? (IN_W - qGap * (qCols - 1)) / qCols : IN_W;
  const quoteTiles = quotes.map(q => {
    const author = String(q.author || '咖友').slice(0, 8);
    const taste = q.taste_label || '';
    const notes = (q.sensory?.notes && q.sensory.notes.length) ? q.sensory.notes.slice(0, 2).join(' · ') : '';
    mctx.font = `400 16px ${FONT}`;
    const ls = _wrapText(mctx, q.content, qTileW - 26, 3);
    const h = 36 + ls.length * 22 + (notes ? 22 : 0) + 12;
    return {author, taste, notes, lines: ls, h};
  });
  const quoteRows = [];
  for (let i = 0; i < quoteTiles.length; i += qCols) {
    const slice = quoteTiles.slice(i, i + qCols);
    const rowH = Math.max(84, ...slice.map(t => t.h));
    quoteRows.push({items: slice, h: rowH});
  }

  // Positive Flavor Clarity & Temperature Arc box (replaces brewing-critique box)
  const showConsensusInBox = Boolean(consensus && !quoteRows.length);
  mctx.font = `500 16.5px ${FONT}`;
  const flavorSummaryLines = showConsensusInBox ? _wrapText(mctx, consensus, IN_W - 44, 2) : [];
  const tempInnerW = IN_W - 32;
  const tempColW = tempInnerW / 3;
  mctx.font = `400 14px ${FONT}`;
  const tempArcMeasured = tempArc.map(item => ({
    stage: item.stage,
    lines: _wrapText(mctx, item.note, tempColW - 22, 2),
  }));
  const maxTempLines = Math.max(1, ...tempArcMeasured.map(item => item.lines.length));
  const tempGridH = 24 + maxTempLines * 20;
  let flavorBoxH = 50;
  if (flavorSummaryLines.length) flavorBoxH += flavorSummaryLines.length * 24 + 10;
  flavorBoxH += tempGridH + 16;

  // Keep standalone headline only when genuinely distinct from bean name & no friend quotes
  mctx.font = `700 24px ${FONT}`;
  const headLines = (headline && !quoteRows.length) ? _wrapText(mctx, headline, IN_W, 1) : [];

  const hasMultiSensLayers = Boolean(sensSummary && Array.isArray(sensSummary.layers) && sensSummary.layers.filter(l => l && l.radar).length >= 2);
  const sensBoxH = (sensSummary && typeof drawPosterSensoryRadar === 'function') ? (hasMultiSensLayers ? 186 : 162) : 0;

  let bodyH = 22 + 38;
  if (sensBoxH) bodyH += sensBoxH + 14;
  if (headLines.length) bodyH += headLines.length * 32 + 8;
  for (const qrRow of quoteRows) bodyH += qrRow.h + 10;
  if (flavorBoxH) bodyH += (quoteRows.length ? 4 : 0) + flavorBoxH + 14;
  const headerH = 84;
  const footerH = 152;
  const cardH = headerH + heroH + telemetryH + bodyH + footerH + 16;
  const H = cardH + PAD * 2;

  // 1.5x DPR (1260px wide) + opaque JPEG avoids iOS WeChat Share Extension 120MB OOM while keeping Retina clarity
  const DPR = 1.5;
  const useOff = typeof OffscreenCanvas !== 'undefined';
  const {canvas, ctx} = _create2dCanvas(Math.round(W * DPR), Math.round(H * DPR));
  ctx.scale(DPR, DPR);
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = 'high';

  // Paper backdrop & inner card
  ctx.fillStyle = '#f3f1e9'; ctx.fillRect(0, 0, W, H);
  _roundRect(ctx, CARD_X, PAD, CARD_W, cardH, 26);
  ctx.fillStyle = '#fffef9'; ctx.fill();
  ctx.strokeStyle = '#e3dfd3'; ctx.lineWidth = 2; ctx.stroke();

  // Header
  let y = PAD + 28;
  _drawBrandIcon(ctx, IN_X, y + 2, 30);
  const spTitle = (typeof currentSpace !== 'undefined' && currentSpace && !currentSpace.is_main && currentSpace.title)
    ? String(currentSpace.title).slice(0, 14)
    : '分杯';
  ctx.font = `700 24px ${FONT}`; ctx.fillStyle = '#1f241d'; ctx.textBaseline = 'top';
  ctx.fillText(spTitle, IN_X + 38, y + 3);
  const titleW = ctx.measureText(spTitle).width;
  ctx.font = `600 13px ${FONT}`; ctx.fillStyle = '#737c6d';
  ctx.fillText('SHARED POUR', IN_X + 46 + titleW, y + 11);
  const stamp = `${date(brew.started_ms)}  ·  #${brew.id}`;
  ctx.font = `500 16px ${FONT}`; ctx.fillStyle = '#6c7566';
  ctx.fillText(stamp, IN_X + IN_W - ctx.measureText(stamp).width, y + 9);

  y = PAD + headerH;
  ctx.strokeStyle = '#ece9df'; ctx.lineWidth = 1.5;
  ctx.beginPath(); ctx.moveTo(IN_X, y); ctx.lineTo(IN_X + IN_W, y); ctx.stroke();
  y += 20;

  // Hero section
  const waterStr = brew.final_cg != null ? `${(brew.final_cg / 100).toFixed(0)}g` : '—';
  const doseStr = brew.dose_g ? `${brew.dose_g}g` : '—';
  const ratioStr = (brew.dose_g && brew.final_cg) ? `1:${(brew.final_cg / 100 / brew.dose_g).toFixed(1)}` : '—';
  const durTempStr = `${duration(brew.duration_ms)}${brew.temp_c ? ` · ${brew.temp_c}°C` : ''}`;
  const fourthTile = (brew.grind_eval && String(brew.grind_eval).trim())
    ? [brew.grind_source === 'bed_photo' ? '研磨度 · 粉床反哺' : '研磨度', String(brew.grind_eval).trim()]
    : _beanOriginTile(bInfo, titleName);

  if (heroImg) {
    const imgW = 272, imgH = 342;
    ctx.save();
    _roundRect(ctx, IN_X, y, imgW, imgH, 18);
    ctx.clip();
    const scale = Math.max(imgW / heroImg.width, imgH / heroImg.height);
    const dw = heroImg.width * scale, dh = heroImg.height * scale;
    ctx.drawImage(heroImg, IN_X + (imgW - dw) / 2, y + (imgH - dh) / 2, dw, dh);
    ctx.restore();
    _roundRect(ctx, IN_X, y, imgW, imgH, 18);
    ctx.strokeStyle = '#e5e2d7';
    ctx.lineWidth = 1.5;
    ctx.stroke();

    const rx = IN_X + imgW + 24, rw = IN_W - imgW - 24;
    ctx.font = `700 28px ${FONT}`;
    ctx.fillStyle = '#1d231b';
    const nameLines = _wrapText(ctx, titleName, rw, 2);
    let ry = y + 2;
    for (const nl of nameLines) { ctx.fillText(nl, rx, ry); ry += 35; }

    if (flavorTags.length) {
      ry += 4;
      let tx = rx;
      ctx.font = `500 13.5px ${FONT}`;
      for (const t of flavorTags) {
        const tw = ctx.measureText(t).width + 18;
        if (tx + tw > rx + rw) break;
        _drawPill(ctx, tx, ry, 25, t, '#edf2ec', '#2f523b', null, 9);
        tx += tw + 7;
      }
      ry += 34;
    } else {
      ry += 8;
    }

    const metrics = [
      ['粉量 / 注水', `${doseStr} → ${waterStr}`],
      ['水粉比', ratioStr],
      ['时长 · 水温', durTempStr],
      fourthTile,
    ];
    const mw = (rw - 10) / 2, mh = 54;
    for (let i = 0; i < 4; i++) {
      const mx = rx + (i % 2) * (mw + 10);
      const my = ry + Math.floor(i / 2) * (mh + 8);
      _roundRect(ctx, mx, my, mw, mh, 11);
      ctx.fillStyle = '#f6f5ef';
      ctx.fill();
      ctx.font = `500 12px ${FONT}`;
      ctx.fillStyle = '#737c6d';
      const lbl = _wrapText(ctx, metrics[i][0], mw - 22, 1)[0] || metrics[i][0];
      ctx.fillText(lbl, mx + 12, my + 8);
      ctx.font = i < 3 ? `700 19px ${SERIF}` : `600 14.5px ${FONT}`;
      ctx.fillStyle = '#1f241d';
      const val = _wrapText(ctx, metrics[i][1], mw - 22, 1)[0] || metrics[i][1];
      ctx.fillText(val, mx + 12, i < 3 ? my + 27 : my + 29);
    }
    const curveY = ry + mh * 2 + 16;
    const curveH = Math.max(88, y + imgH - curveY);
    _drawMiniCurve(ctx, rx, curveY, rw, curveH, brew, ghost);
  } else {
    ctx.font = `700 31px ${FONT}`;
    ctx.fillStyle = '#1d231b';
    ctx.fillText(_wrapText(ctx, titleName, IN_W, 1)[0] || titleName, IN_X, y);
    let ry = y + 44;
    const metrics = [['粉量 / 注水', `${doseStr} → ${waterStr}`], ['水粉比', ratioStr], ['时长 · 水温', durTempStr], fourthTile];
    const mw = (IN_W - 24) / 4;
    for (let i = 0; i < 4; i++) {
      const mx = IN_X + i * (mw + 8);
      _roundRect(ctx, mx, ry, mw, 60, 12);
      ctx.fillStyle = '#f6f5ef';
      ctx.fill();
      ctx.font = `500 12.5px ${FONT}`;
      ctx.fillStyle = '#737c6d';
      ctx.fillText(_wrapText(ctx, metrics[i][0], mw - 20, 1)[0] || metrics[i][0], mx + 12, ry + 10);
      ctx.font = i < 3 ? `700 19px ${SERIF}` : `600 14.5px ${FONT}`;
      ctx.fillStyle = '#1f241d';
      ctx.fillText(_wrapText(ctx, metrics[i][1], mw - 20, 1)[0] || metrics[i][1], mx + 12, i < 3 ? ry + 31 : ry + 33);
    }
    _drawMiniCurve(ctx, IN_X, ry + 72, IN_W, 130, brew, ghost);
  }

  // Brew Telemetry & Rhythm Scores Band
  ctx.textBaseline = 'top';
  y = PAD + headerH + heroH + 6;
  if (curveFacts.length) {
    let fx = IN_X;
    ctx.font = `500 13px ${FONT}`;
    for (const f of curveFacts) {
      const tw = ctx.measureText(f).width + 20;
      if (fx + tw > IN_X + IN_W) break;
      _drawPill(ctx, fx, y + 4, 28, f, '#f6f5ef', '#4f5949', '#e5e2d7', 10);
      fx += tw + 8;
    }
    y += factsRowH + 10;
  }

  if (rhythmItems.length) {
    const gap = 10;
    const rw = (IN_W - gap * (rhythmItems.length - 1)) / rhythmItems.length;
    for (let i = 0; i < rhythmItems.length; i++) {
      const item = rhythmItems[i];
      const rx = IN_X + i * (rw + gap);
      _roundRect(ctx, rx, y, rw, rhythmRowH, 12);
      ctx.fillStyle = '#f8f7f1'; ctx.fill();
      ctx.strokeStyle = '#e5e2d7'; ctx.lineWidth = 1.2; ctx.stroke();

      ctx.font = `600 13.5px ${FONT}`; ctx.fillStyle = '#495243';
      ctx.fillText(item.label, rx + 14, y + 11);

      const scoreTxt = `${item.score}/5 · ${item.tone.tag}`;
      ctx.font = `600 13px ${FONT}`; ctx.fillStyle = item.tone.fg;
      ctx.fillText(scoreTxt, rx + rw - 14 - ctx.measureText(scoreTxt).width, y + 11);

      const barX = rx + 14, barY = y + 38, barW = rw - 28, barH = 8;
      _roundRect(ctx, barX, barY, barW, barH, 4);
      ctx.fillStyle = '#e6e4d9'; ctx.fill();
      _roundRect(ctx, barX, barY, Math.max(12, barW * (item.score / 5)), barH, 4);
      ctx.fillStyle = item.tone.bar; ctx.fill();
    }
    y += rhythmRowH + 10;
  }

  // Review & Tasting section
  y += 6;
  ctx.strokeStyle = '#ece9df';
  ctx.lineWidth = 1.5;
  ctx.beginPath();
  ctx.moveTo(IN_X, y);
  ctx.lineTo(IN_X + IN_W, y);
  ctx.stroke();
  y += 20;

  ctx.font = `700 14px ${FONT}`;
  ctx.fillStyle = '#385b43';
  ctx.fillText(sectionKicker, IN_X, y + 6);
  if (tastePills.length) {
    let px = IN_X + IN_W;
    ctx.font = `500 13.5px ${FONT}`;
    for (let i = tastePills.length - 1; i >= 0; i--) {
      const tw = ctx.measureText(tastePills[i]).width + 20;
      px -= tw;
      _drawPill(ctx, px, y, 26, tastePills[i], '#edf2ec', '#2f523b', null, 10);
      px -= 8;
    }
  }
  y += 38;

  if (sensBoxH) {
    drawPosterSensoryRadar(ctx, IN_X, y, IN_W, sensBoxH, sensSummary, FONT);
    y += sensBoxH + 14;
  }

  if (headLines.length) {
    ctx.font = `700 24px ${FONT}`;
    ctx.fillStyle = '#1d231b';
    for (const hl of headLines) { ctx.fillText(hl, IN_X, y); y += 32; }
    y += 8;
  }

  for (const qrRow of quoteRows) {
    for (let i = 0; i < qrRow.items.length; i++) {
      const qt = qrRow.items[i];
      const qx = IN_X + i * (qTileW + qGap);
      _roundRect(ctx, qx, y, qTileW, qrRow.h, 12);
      ctx.fillStyle = '#f7f5ee'; ctx.fill();
      ctx.strokeStyle = '#e6e3d8'; ctx.lineWidth = 1.2; ctx.stroke();
      _roundRect(ctx, qx + 12, y, 28, 3.5, 2);
      ctx.fillStyle = '#385b43'; ctx.fill();

      // Header row: author left, taste pill right
      let maxAuthorW = qTileW - 26;
      if (qt.taste) {
        ctx.font = `500 11.5px ${FONT}`;
        const pillW = ctx.measureText(qt.taste).width + 14;
        _drawPill(ctx, qx + qTileW - 12 - pillW, y + 10, 20, qt.taste, '#e9f0e8', '#2f523b', null, 7);
        maxAuthorW = Math.max(48, qTileW - 28 - pillW);
      }
      ctx.font = `600 13.5px ${FONT}`; ctx.fillStyle = '#243a2b';
      const authorTxt = _wrapText(ctx, qt.author, maxAuthorW, 1)[0] || qt.author;
      ctx.fillText(authorTxt, qx + 13, y + 12);

      // Quote body
      ctx.font = `400 16px ${FONT}`; ctx.fillStyle = '#363e32';
      let qy = y + 36;
      for (const ql of qt.lines) { ctx.fillText(ql, qx + 13, qy); qy += 22; }

      // Optional bottom flavor notes
      if (qt.notes) {
        ctx.font = `500 12px ${FONT}`; ctx.fillStyle = '#6c7a67';
        const noteTxt = _wrapText(ctx, qt.notes, qTileW - 26, 1)[0] || qt.notes;
        ctx.fillText(noteTxt, qx + 13, y + qrRow.h - 22);
      }
    }
    y += qrRow.h + 10;
  }

  // Positive Flavor Clarity & Temperature Evolution card (replaces brewing-critique box)
  if (flavorBoxH) {
    if (quoteRows.length) y += 4;
    _roundRect(ctx, IN_X, y, IN_W, flavorBoxH, 14);
    ctx.fillStyle = '#f6f8f4'; ctx.fill();
    ctx.strokeStyle = '#dce3d9'; ctx.lineWidth = 1.5; ctx.stroke();
    _roundRect(ctx, IN_X, y + 13, 4, flavorBoxH - 26, 2); ctx.fillStyle = '#385b43'; ctx.fill();
    _drawSparkIcon(ctx, IN_X + 26, y + 25, 7, '#2f523b');
    ctx.font = `700 14.5px ${FONT}`; ctx.fillStyle = '#1f4d3a';
    ctx.fillText('风味表现', IN_X + 39, y + 18);
    if (flavorBadge) {
      ctx.font = `600 12.5px ${FONT}`;
      const badgeTxt = _wrapText(ctx, flavorBadge, 360, 1)[0] || flavorBadge;
      const bw = ctx.measureText(badgeTxt).width + 20;
      _drawPill(ctx, IN_X + IN_W - 16 - bw, y + 13, 24, badgeTxt, '#e6efe8', '#1f4d3a', null, 10);
    }
    let fy = y + 50;
    if (flavorSummaryLines.length) {
      ctx.font = `500 16.5px ${FONT}`; ctx.fillStyle = '#2d362a';
      for (const fl of flavorSummaryLines) { ctx.fillText(fl, IN_X + 20, fy); fy += 24; }
      fy += 10;
    }
    const gridX = IN_X + 16;
    for (let i = 0; i < tempArcMeasured.length; i++) {
      const colX = gridX + i * tempColW;
      if (i > 0) {
        ctx.strokeStyle = '#dfe6dc'; ctx.lineWidth = 1;
        ctx.beginPath(); ctx.moveTo(colX, fy + 2); ctx.lineTo(colX, fy + tempGridH - 4); ctx.stroke();
      }
      const item = tempArcMeasured[i];
      ctx.font = `600 12.5px ${FONT}`; ctx.fillStyle = '#2f523b';
      ctx.fillText(item.stage, colX + 11, fy);
      ctx.font = `400 14px ${FONT}`; ctx.fillStyle = '#2e362b';
      let ly = fy + 22;
      for (const ln of item.lines) { ctx.fillText(ln, colX + 11, ly); ly += 20; }
    }
    y += flavorBoxH + 14;
  }

  // Ticket perforated divider + compact QR footer
  const footY = PAD + cardH - footerH;
  ctx.save(); ctx.strokeStyle = '#dcd8ca'; ctx.lineWidth = 2; ctx.setLineDash([7, 7]);
  ctx.beginPath(); ctx.moveTo(CARD_X + 22, footY); ctx.lineTo(CARD_X + CARD_W - 22, footY); ctx.stroke(); ctx.restore();
  for (const nx of [CARD_X, CARD_X + CARD_W]) {
    ctx.fillStyle = '#f3f1e9'; ctx.beginPath(); ctx.arc(nx, footY, 13, 0, Math.PI * 2); ctx.fill();
  }
  const qrSize = 114;
  _drawQr(ctx, qr, IN_X + IN_W - qrSize, footY + 19, qrSize);
  const tx = IN_X, ty = footY + 34;
  ctx.font = `700 22px ${FONT}`; ctx.fillStyle = '#1f241d'; ctx.fillText('扫码一起品鉴', tx, ty);
  ctx.font = `400 16px ${FONT}`; ctx.fillStyle = '#5a6355';
  ctx.fillText('记风味 · 看曲线 · 拍粉床', tx, ty + 34);
  ctx.font = `500 14px ${FONT}`; ctx.fillStyle = '#8b9484';
  ctx.fillText(location.host + location.pathname.replace(/\/$/, ''), tx, ty + 66);

  const encodeJpeg = async quality => {
    if (typeof canvas.convertToBlob === 'function') {
      return await canvas.convertToBlob({type: 'image/jpeg', quality});
    }
    return await new Promise(resolve => {
      if (canvas.toBlob) canvas.toBlob(b => resolve(b || _dataUrlToBlob(canvas.toDataURL('image/jpeg', quality), 'image/jpeg')), 'image/jpeg', quality);
      else resolve(_dataUrlToBlob(canvas.toDataURL('image/jpeg', quality), 'image/jpeg'));
    });
  };
  let blob = await encodeJpeg(0.90);
  if (blob && blob.size > 750_000) blob = await encodeJpeg(0.82);

  const mime = blob?.type || 'image/jpeg';
  const ext = mime === 'image/png' ? 'png' : 'jpg';
  const isWeChat = /MicroMessenger/i.test(navigator.userAgent || '');
  const previewUrl = (!isWeChat && typeof URL !== 'undefined' && URL.createObjectURL)
    ? URL.createObjectURL(blob)
    : await _blobToDataUrl(blob);
  return {
    previewUrl,
    isObjectUrl: !isWeChat && previewUrl.startsWith('blob:'),
    blob,
    shareUrl,
    filename: `shared-pour-${brew.id}.${ext}`,
  };
}

function _blobToDataUrl(blob) {
  return new Promise((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => resolve(String(r.result || ''));
    r.onerror = () => reject(new Error('图片读取失败'));
    r.readAsDataURL(blob);
  });
}

function _dataUrlToBlob(dataUrl, fallbackMime = 'image/jpeg') {
  const parts = String(dataUrl || '').split(',');
  const m = /^data:([^;,]+)/i.exec(parts[0] || '');
  const mime = (m && m[1]) ? m[1] : fallbackMime;
  const bin = atob(parts[1] || '');
  const buf = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) buf[i] = bin.charCodeAt(i);
  return new Blob([buf], {type: mime});
}

// Bottom-sheet share controller (synchronous Blob Web Share + 4-entry LRU + pointerdown pre-warm)
let _sheetBound = false, _sheetSeq = 0;
let _curBlob = null, _curFilename = 'shared-pour.jpg', _curShareText = '', _curShareTitle = '分杯 · 共饮风味图卡';
let _curSheetCtx = null;
const _posterMemo = new Map();
const _posterInflight = new Map();
const POSTER_LRU_MAX = 4;

function _posterSig(brew, bean, card) {
  const comments = brew.comments || [];
  const sp = (typeof currentSpace !== 'undefined' && currentSpace) ? currentSpace : null;
  return JSON.stringify([
    'v9-surgical-flavor-jpg', sp?.is_main, sp?.slug || '', sp?.title || '',
    brew.id, brew.bean, brew.dose_g, brew.temp_c, brew.grind_eval, brew.grind_source,
    brew.duration_ms, brew.final_cg,
    bean?.id, bean?.has_art, bean?.has_image, bean?.art_url, bean?.image_url, bean?.notes,
    bean?.origin, bean?.variety, bean?.roaster, bean?.roast_date, bean?.freshness_label,
    card?.headline, card?.consensus, card?.temp_arc,
    brew.ai_review?.updated_ms, brew.ai_review?.triage,
    brew.sensory_summary?.count, brew.sensory_summary?.radar,
    comments.map(c => `${c.id}:${c.taste_label || ''}:${(c.content || '').slice(0, 24)}`).join('|'),
  ]);
}

function _memoGetPoster(sig) {
  if (!_posterMemo.has(sig)) return null;
  const out = _posterMemo.get(sig);
  _posterMemo.delete(sig);
  _posterMemo.set(sig, out);
  return out;
}

function _memoSetPoster(sig, out) {
  if (_posterMemo.has(sig)) _posterMemo.delete(sig);
  _posterMemo.set(sig, out);
  while (_posterMemo.size > POSTER_LRU_MAX) {
    const oldestKey = _posterMemo.keys().next().value;
    const old = _posterMemo.get(oldestKey);
    _posterMemo.delete(oldestKey);
    if (old && old.isObjectUrl) setTimeout(() => URL.revokeObjectURL(old.previewUrl), 4000);
  }
}

function _getOrBuildPoster(brew, bean, card) {
  const sig = _posterSig(brew, bean, card);
  const hit = _memoGetPoster(sig);
  if (hit) return Promise.resolve(hit);
  if (_posterInflight.has(sig)) return _posterInflight.get(sig);
  const p = buildSharePosterDataUrl(brew, bean, card).then(out => {
    _memoSetPoster(sig, out);
    return out;
  }).finally(() => { _posterInflight.delete(sig); });
  _posterInflight.set(sig, p);
  return p;
}

function prewarmSharePoster(brew, bean) {
  if (!brew || brew.practice || brew.status === 'running') return;
  _getOrBuildPoster(brew, bean, brew.share_card || null).catch(() => {});
}

function _closeShareSheet() {
  const bd = document.getElementById('share-sheet-backdrop');
  if (!bd) return;
  bd.hidden = true;
  bd.setAttribute('aria-hidden', 'true');
}

function _downloadCurrentPoster() {
  if (!_curBlob) return;
  const ua = navigator.userAgent || '';
  if (/MicroMessenger/i.test(ua)) {
    if (typeof toast === 'function') toast('微信内长按图卡即可保存或转发');
    return;
  }
  if (/iPhone|iPad|iPod/i.test(ua)) {
    if (typeof toast === 'function') toast('长按图卡存相册，或点「分享」');
    return;
  }
  const u = URL.createObjectURL(_curBlob);
  const a = document.createElement('a');
  a.href = u; a.download = _curFilename;
  document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(u), 3000);
  if (typeof toast === 'function') toast('图卡已保存，可直接发微信');
}

function _ensureShareSheetBound() {
  if (_sheetBound) return;
  _sheetBound = true;
  const bd = document.getElementById('share-sheet-backdrop');
  const closeBtn = document.getElementById('share-sheet-close');
  const refreshBtn = document.getElementById('share-sheet-refresh');
  const sendBtn = document.getElementById('share-poster-send');
  const saveBtn = document.getElementById('share-poster-save');
  if (!bd) return;
  closeBtn?.addEventListener('click', _closeShareSheet);
  bd.addEventListener('click', ev => { if (ev.target === bd) _closeShareSheet(); });
  window.addEventListener('keydown', ev => { if (ev.key === 'Escape' && !bd.hidden) _closeShareSheet(); });
  refreshBtn?.addEventListener('click', () => {
    if (_curSheetCtx) openBrewShareSheet(_curSheetCtx.brew, _curSheetCtx.bean, {..._curSheetCtx.opts, forceRefresh: true});
  });
  sendBtn?.addEventListener('click', async () => {
    if (!_curBlob) return;
    if (typeof trackUxEvent === 'function') trackUxEvent('share_send', _curFilename);
    try {
      const mime = _curBlob.type || 'image/jpeg';
      const file = new File([_curBlob], _curFilename, {type: mime});
      if (navigator.canShare && navigator.canShare({files: [file]})) {
        // Omit title/text/url so iOS WeChat Share Extension receives a single clean image item
        await navigator.share({files: [file]});
        return;
      }
    } catch (err) {
      if (err && err.name === 'AbortError') return;
      if (typeof reportClientError === 'function') {
        reportClientError('share_fail', `${err?.name || 'Error'}: ${err?.message || 'share failed'}`, _curFilename);
      }
    }
    _downloadCurrentPoster();
  });
  saveBtn?.addEventListener('click', () => {
    if (typeof trackUxEvent === 'function') trackUxEvent('share_save', _curFilename);
    _downloadCurrentPoster();
  });
}

async function openBrewShareSheet(brew, bean, opts = {}) {
  _ensureShareSheetBound();
  const bd = document.getElementById('share-sheet-backdrop');
  const titleEl = document.getElementById('share-sheet-title');
  const refreshBtn = document.getElementById('share-sheet-refresh');
  const loadingEl = document.getElementById('share-poster-loading');
  const imgEl = document.getElementById('share-poster-img');
  const sendBtn = document.getElementById('share-poster-send');
  const saveBtn = document.getElementById('share-poster-save');
  if (!bd || !imgEl || !sendBtn) return;

  _curSheetCtx = {brew, bean, opts};
  if (typeof trackUxEvent === 'function') trackUxEvent('share_open', `brew:${brew?.id || 0}`);
  const seq = ++_sheetSeq;
  const comments = brew.comments || [];
  const name = brew.bean || bean?.name || `第 ${brew.id} 杯`;
  if (titleEl) titleEl.textContent = `分享 · ${name}`;
  if (refreshBtn) { refreshBtn.hidden = !(brew.ai_enabled && comments.length > 0); refreshBtn.disabled = true; }

  _curBlob = null;
  sendBtn.disabled = true;
  sendBtn.textContent = '生成中...';
  if (saveBtn) saveBtn.disabled = true;
  imgEl.hidden = true;
  if (loadingEl) {
    loadingEl.hidden = false;
    const sp = loadingEl.querySelector('span:last-child');
    if (sp) sp.textContent = opts.forceRefresh ? '正在结合品鉴重绘图卡...' : '正在生成风味图卡...';
  }
  bd.hidden = false;
  bd.setAttribute('aria-hidden', 'false');

  const needAiCard = Boolean(brew.ai_enabled && comments.length > 0 && typeof opts.fetchShareCard === 'function');
  const applyPoster = async card => {
    const shareUrl = brewShareUrl(brew.id);
    const copyBase = card?.copy_text || [
      card?.headline || `${name}｜这一杯风味档案`,
      card?.consensus || brew.ai_review?.summary || '',
      card?.next_pot ? `下一壶共识：${card.next_pot}` : '',
    ].filter(Boolean).join('\n');
    _curShareText = `${copyBase}\n点击填写品鉴：${shareUrl}`;
    _curShareTitle = `${name} · 分杯风味图卡`;

    const out = await _getOrBuildPoster(brew, bean, card);
    if (seq !== _sheetSeq) return;
    _curBlob = out.blob;
    _curFilename = out.filename;
    imgEl.src = out.previewUrl;
    imgEl.alt = `${name} 共饮风味图卡`;
    imgEl.hidden = false;
    if (loadingEl) loadingEl.hidden = true;
    sendBtn.disabled = false;
    sendBtn.textContent = '分享';
    if (saveBtn) saveBtn.disabled = false;
  };

  let bgPending = false;
  try {
    let card = brew.share_card || null;
    if (opts.forceRefresh && needAiCard) {
      card = await opts.fetchShareCard(brew.id, true);
      if (seq !== _sheetSeq) return;
      brew.share_card = card;
    }
    await applyPoster(card);
    if (seq !== _sheetSeq) return;
    if (!opts.forceRefresh && needAiCard && !card) {
      bgPending = true;
      opts.fetchShareCard(brew.id, false).then(async fresh => {
        if (!fresh) return;
        brew.share_card = fresh;
        if (seq !== _sheetSeq || bd.hidden) return;
        await applyPoster(fresh);
      }).catch(() => {}).finally(() => {
        if (seq === _sheetSeq && refreshBtn) refreshBtn.disabled = false;
      });
    }
  } catch (err) {
    if (seq !== _sheetSeq) return;
    if (loadingEl) {
      loadingEl.hidden = false;
      const sp = loadingEl.querySelector('span:last-child');
      if (sp) sp.textContent = '图卡生成失败，可点「复制」分享';
    }
    sendBtn.disabled = true;
    sendBtn.textContent = '暂不可用';
    if (typeof toast === 'function') toast(err?.message || '图卡生成失败');
  } finally {
    if (seq === _sheetSeq && refreshBtn && !bgPending) refreshBtn.disabled = false;
  }
}
