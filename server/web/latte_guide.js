'use strict';

let _latteCoachSeq = 0;

const LATTE_STAGE_META = [
  {key: 'integrate', num: '1', label: '融合', heightTxt: '距液面 5cm', flowTxt: '细流穿透不翻白'},
  {key: 'pour', num: '2', label: '起图', heightTxt: '贴近液面 1cm', flowTxt: '压低放量推白'},
  {key: 'cut', num: '3', label: '收尾', heightTxt: '抬高 5cm', flowTxt: '垂直细流拉断'},
];

const LATTE_PATTERN_INFO = {
  heart: {
    name: '爱心',
    step2Cue: '在杯心偏上（心形凹口处）贴面稳注不乱拖，原地把白奶泡向前方两侧撑成大圆；九分满后直接原地垂直抬高，沿中线向下一次拉断收尖',
    cutX1: 92, cutY1: 70, cutX2: 92, cutY2: 118,
  },
  tulip: {
    name: '郁金香',
    step2Cue: '底瓣→中瓣→顶心分三下贴面轻推（每层微退落点），最后留在顶心凹口处直接原地抬高，沿中线向下贯穿三层收尾',
    cutX1: 92, cutY1: 68, cutX2: 92, cutY2: 118,
  },
  rosetta: {
    name: '树叶',
    step2Cue: '中下方贴面匀摆铺底瓣，边摆边向上方杯缘后退铺叶；退到叶顶停摆后，直接原地抬高向下直穿拉出叶脉',
    cutX1: 92, cutY1: 60, cutX2: 92, cutY2: 118,
  },
  swan: {
    name: '天鹅',
    step2Cue: '先摆出半侧翼底，再收细水流向上沿 S 弯画出天鹅颈与头部，画到头部后原地轻抬向喙尖微挑收口',
    cutX1: 103, cutY1: 61, cutX2: 114, cutY2: 57,
  },
  base: {
    name: '基础起白',
    step2Cue: '六分满后在杯心偏上贴面稳注，原地撑出饱满白圆；九分满后直接原地抬高，沿中线向下切过收尾',
    cutX1: 92, cutY1: 70, cutX2: 92, cutY2: 118,
  },
};

function _inferFocusStage(critique) {
  const nd = critique?.next_drill || {};
  if (nd.focus_stage && ['integrate', 'pour', 'cut'].includes(nd.focus_stage)) return nd.focus_stage;
  const sc = critique?.scores || {};
  const pairs = [
    ['integrate', Math.min(Number(sc.foam || 5), Number(sc.contrast || 5))],
    ['pour', Number(sc.symmetry || 5)],
    ['cut', Number(sc.pull_through || 5)],
  ];
  pairs.sort((a, b) => a[1] - b[1]);
  return pairs[0][0];
}

function _lerp(a, b, t) {
  return a + (b - a) * Math.max(0, Math.min(1, t));
}

function _patternFoamMarkup(g) {
  if (g === 'heart') {
    return '<path d="M92 116 C68 102 58 86 63 72 C68 60 83 61 92 72 C101 61 116 60 121 72 C126 86 116 102 92 116Z" fill="#fffef9" stroke="#d9d2c3" stroke-width="1.3"/>';
  }
  if (g === 'tulip') {
    // True barista tulip (poured 12->6): wide bottom U-wrap at far side (y=98..118), middle wrap (y=84..101), small top heart (cleft at 12, tip at 6)
    return ''
      + '<path d="M67 96 Q92 120 117 96" fill="none" stroke="#fffef9" stroke-width="9.5" stroke-linecap="round"/>'
      + '<path d="M72 82 Q92 102 112 82" fill="none" stroke="#fffef9" stroke-width="8.2" stroke-linecap="round"/>'
      + '<path d="M92 80 C83 75 81 67 85 63 C88 60 91 62 92 65 C93 62 96 60 99 63 C103 67 101 75 92 80Z" fill="#fffef9"/>';
  }
  if (g === 'rosetta') {
    return ''
      + '<path d="M92 113 C73 105 68 95 82 89 C105 84 107 74 82 69 C70 66 79 59 92 60" fill="none" stroke="#fffef9" stroke-width="7" stroke-linecap="round"/>'
      + '<path d="M92 113 C111 105 116 95 102 89 C79 84 77 74 102 69 C114 66 105 59 92 60" fill="none" stroke="#fffef9" stroke-width="4" stroke-linecap="round" opacity="0.72"/>';
  }
  if (g === 'swan') {
    return ''
      + '<path d="M66 99 Q86 110 109 94" fill="none" stroke="#fffef9" stroke-width="8.8" stroke-linecap="round"/>'
      + '<path d="M72 86 Q88 95 104 82" fill="none" stroke="#fffef9" stroke-width="6.8" stroke-linecap="round"/>'
      + '<path d="M102 97 C95 83 84 72 92 60 C97 54 105 56 103 64" fill="none" stroke="#fffef9" stroke-width="4" stroke-linecap="round"/>'
      + '<circle cx="103" cy="61" r="3.6" fill="#fffef9"/>';
  }
  return '<circle cx="92" cy="86" r="18" fill="#fffef9" stroke="#d9d2c3" stroke-width="1.3"/>';
}

function _patternPathMarkup(g, uid) {
  if (g === 'tulip') {
    // 3 downward pushes stepping back toward 12 o'clock; Layer 3 finishes at (92, 68) — exact start of Step 3 cut!
    return ''
      + `<circle cx="92" cy="86" r="2.6" fill="#2f6642"/><path d="M92 86 L92 96" fill="none" stroke="#2f6642" stroke-width="2" stroke-linecap="round" marker-end="url(#lg-arr-${uid})"/>`
      + `<circle cx="92" cy="75" r="2.6" fill="#2f6642"/><path d="M92 75 L92 84" fill="none" stroke="#2f6642" stroke-width="2" stroke-linecap="round" marker-end="url(#lg-arr-${uid})"/>`
      + `<circle cx="92" cy="64" r="2.6" fill="#2f6642"/><path d="M92 64 L92 68" fill="none" stroke="#2f6642" stroke-width="2" stroke-linecap="round"/>`;
  }
  if (g === 'rosetta') {
    // Start wiggling at bottom-center (y=102) & retreat upward to leaf tip (92, 60) — exact start of Step 3 cut!
    return `<path d="M92 102 C79 95 105 88 80 80 C103 73 82 67 92 60" fill="none" stroke="#2f6642" stroke-width="2.2" stroke-linecap="round" marker-end="url(#lg-arr-${uid})"/>`;
  }
  if (g === 'swan') {
    return `<path d="M102 94 C95 82 84 72 92 60 C97 54 105 56 103 61" fill="none" stroke="#2f6642" stroke-width="2.2" stroke-linecap="round" marker-end="url(#lg-arr-${uid})"/>`;
  }
  // Heart & base: anchor steady at upper-center (92, 70..74) & bloom white orb outward (NOT dragging down to the bottom!); Step 3 lifts straight up from (92, 70) & cuts down!
  return ''
    + '<circle cx="92" cy="72" r="11" fill="none" stroke="#2f6642" stroke-width="1.2" stroke-dasharray="3 3" opacity="0.55"/>'
    + `<path d="M84 79 Q77 86 73 92" fill="none" stroke="#2f6642" stroke-width="1.8" stroke-linecap="round" opacity="0.82" marker-end="url(#lg-arr-${uid})"/>`
    + `<path d="M100 79 Q107 86 111 92" fill="none" stroke="#2f6642" stroke-width="1.8" stroke-linecap="round" opacity="0.82" marker-end="url(#lg-arr-${uid})"/>`
    + '<circle cx="92" cy="72" r="6" fill="#2f6642" opacity="0.18"/><circle cx="92" cy="72" r="3" fill="#2f6642"/>';
}

function _cubicPt(p0, p1, p2, p3, t) {
  const mt = 1 - t;
  return [
    mt * mt * mt * p0[0] + 3 * mt * mt * t * p1[0] + 3 * mt * t * t * p2[0] + t * t * t * p3[0],
    mt * mt * mt * p0[1] + 3 * mt * mt * t * p1[1] + 3 * mt * t * t * p2[1] + t * t * t * p3[1],
  ];
}

function _step3CutProgress(p) {
  // First 28%: vertical lift in place (1cm -> 5cm); remaining 72%: forward thin-stream pull-through!
  return p <= 0.28 ? 0 : (p - 0.28) / 0.72;
}

function _topDotPos(g, stageIdx, p) {
  if (stageIdx === 0) {
    const a = p * Math.PI * 2 - Math.PI / 2;
    return [92 + Math.cos(a) * 18, 86 + Math.sin(a) * 18];
  }
  if (stageIdx === 1) {
    if (g === 'tulip') {
      // Layer 1 (86->96), Layer 2 (75->84), Layer 3 (64->68): ends cleanly at (92, 68) === Step 3 start!
      const seg = Math.min(2, Math.floor(p * 3));
      const lp = (p * 3) - seg;
      const spans = [[86, 96], [75, 84], [64, 68]];
      return [92, _lerp(spans[seg][0], spans[seg][1], lp)];
    }
    if (g === 'rosetta') {
      // Wiggle side-to-side while retreating 102->60; ends cleanly at (92, 60) === Step 3 start!
      const amp = 12 * (1 - 0.35 * p);
      return [92 + Math.sin(p * Math.PI * 6) * amp, _lerp(102, 60, p)];
    }
    if (g === 'swan') {
      if (p < 0.45) {
        const u = p / 0.45;
        return [_lerp(72, 102, u), _lerp(98, 94, u)];
      }
      const q = (p - 0.45) / 0.55;
      if (q < 0.65) {
        return _cubicPt([102, 94], [95, 82], [84, 72], [92, 60], q / 0.65);
      }
      return _cubicPt([92, 60], [97, 54], [105, 56], [103, 61], (q - 0.65) / 0.35);
    }
    // Heart & base: stay anchored at upper-center (74->70) as cup levels; ends cleanly at (92, 70) === Step 3 start!
    return [92, _lerp(74, 70, p)];
  }
  const info = LATTE_PATTERN_INFO[g] || LATTE_PATTERN_INFO.base;
  const cp = _step3CutProgress(p);
  return [_lerp(info.cutX1, info.cutX2, cp), _lerp(info.cutY1, info.cutY2, cp)];
}

function buildLatteMotionCoach(critique) {
  const uid = ++_latteCoachSeq;
  const nd = critique?.next_drill || {};
  const g = LATTE_PATTERN_INFO[nd.pattern_guide] ? nd.pattern_guide : 'base';
  const pInfo = LATTE_PATTERN_INFO[g];
  const focusStage = _inferFocusStage(critique);
  const startFill = Math.max(45, Math.min(75, Number(nd.start_fill_pct) || 60));
  const focusIdx = Math.max(0, LATTE_STAGE_META.findIndex(s => s.key === focusStage));

  let activeStep = focusIdx;
  let playing = false;
  let rafId = 0;
  let startTs = 0;
  const STEP_MS = 2300;
  const TOTAL_MS = STEP_MS * 3;
  const reduceMotion = typeof window !== 'undefined' && window.matchMedia?.('(prefers-reduced-motion: reduce)')?.matches;

  const box = element('div', 'latte-coach-box');

  // Header bar with focus callout + Play/Pause button
  const head = element('div', 'latte-coach-head');
  const titleGroup = element('div', 'latte-coach-title-group');
  titleGroup.append(
    element('span', 'latte-box-label', `${pInfo.name} · 双视角动作图解`),
    element('span', 'latte-focus-pill', `本杯重点改：第 ${focusIdx + 1} 步${LATTE_STAGE_META[focusIdx].label}`),
  );
  const playBtn = element('button', 'quiet-btn copy-btn latte-play-btn');
  playBtn.type = 'button';
  playBtn.textContent = '演示动画';
  head.append(titleGroup, playBtn);

  // 3 clickable step tabs
  const tabs = element('div', 'latte-step-tabs');
  const tabBtns = LATTE_STAGE_META.map((st, idx) => {
    const b = element('button', 'latte-step-tab' + (idx === focusIdx ? ' is-focus' : ''));
    b.type = 'button';
    b.append(element('b', '', `${st.num}. ${st.label}`));
    if (idx === focusIdx) b.append(element('em', 'latte-step-mark', '重点'));
    b.addEventListener('click', () => {
      stopPlay();
      activeStep = idx;
      paint(idx, 0.78);
    });
    tabs.append(b);
    return b;
  });

  // Dual-view SVG (Left: Top-down cup | Right: Side-view pitcher height & cup tilt)
  const svg = document.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('viewBox', '0 0 380 172');
  svg.setAttribute('class', 'latte-dual-svg');
  svg.setAttribute('role', 'img');
  svg.setAttribute('aria-label', `${pInfo.name}拉花俯视与侧视分步动作示意图`);
  svg.innerHTML =
    `<defs>`
    + `<marker id="lg-arr-${uid}" viewBox="0 0 8 8" refX="6" refY="4" markerWidth="5.5" markerHeight="5.5" orient="auto-start-reverse">`
    + `<path d="M1 1.5L6.5 4L1 6.5" fill="none" stroke="#2f6642" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"/></marker>`
    + `<marker id="lg-cut-${uid}" viewBox="0 0 8 8" refX="6" refY="4" markerWidth="5.5" markerHeight="5.5" orient="auto-start-reverse">`
    + `<path d="M1 1.5L6.5 4L1 6.5" fill="none" stroke="#c27d38" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"/></marker>`
    + `<clipPath id="lg-cup-clip-${uid}"><path d="M250 88 L259 131 Q295 142 331 131 L340 88 Z"/></clipPath>`
    + `</defs>`
    // Subtle card dividers
    + `<rect x="4" y="4" width="180" height="164" rx="11" fill="#f8f6ef" stroke="#e5e3d8"/>`
    + `<rect x="192" y="4" width="184" height="164" rx="11" fill="#f8f6ef" stroke="#e5e3d8"/>`
    + `<text x="16" y="21" fill="#72756a" font-size="9.5" font-weight="600">杯口俯视 · 手法轨迹</text>`
    + `<text x="204" y="21" fill="#72756a" font-size="9.5" font-weight="600">杯身侧视 · 缸嘴高度</text>`
    // Left panel: Top-down cup (centered cleanly at cy=86, r=47 — zero collision with heading!)
    + (g !== 'swan' ? `<text x="92" y="34" text-anchor="middle" fill="#8b9082" font-size="8.5" font-weight="600">缸嘴方向 ↓</text>` : '')
    + `<path d="M140 77c8 0 11 4.5 11 9s-3 9-11 9" fill="none" stroke="#c2c7b8" stroke-width="3.4" stroke-linecap="round"/>`
    + `<circle cx="92" cy="86" r="47" fill="#fffef9" stroke="#c2c7b8" stroke-width="2.2"/>`
    + `<circle cx="92" cy="86" r="41" fill="#9c724d" opacity="0.28" stroke="#b38d68" stroke-width="1"/>`
    + `<circle cx="92" cy="86" r="36" fill="none" stroke="#9c724d" stroke-width="0.9" stroke-dasharray="2.5 3.5" opacity="0.45"/>`
    + `<g class="lg-swirl-layer">`
    + `<circle cx="92" cy="86" r="18" fill="none" stroke="#2f6642" stroke-width="1.9" stroke-dasharray="5 3.5" opacity="0.85"/>`
    + `<path d="M92 68 A18 18 0 0 1 110 86" fill="none" stroke="#2f6642" stroke-width="2.2" marker-end="url(#lg-arr-${uid})"/>`
    + `</g>`
    + `<g class="lg-foam-layer">${_patternFoamMarkup(g)}</g>`
    + `<g class="lg-path-layer">${_patternPathMarkup(g, uid)}</g>`
    + `<line class="lg-cut-line" x1="${pInfo.cutX1}" y1="${pInfo.cutY1}" x2="${pInfo.cutX2}" y2="${pInfo.cutY2}" stroke="#c27d38" stroke-width="2.3" stroke-dasharray="4 3" marker-end="url(#lg-cut-${uid})"/>`
    + `<circle class="lg-dot-halo" cx="92" cy="86" r="7" fill="#2f6642" opacity="0.22"/>`
    + `<circle class="lg-dot-core" cx="92" cy="86" r="3.6" fill="#2f6642" stroke="#fffef9" stroke-width="1.4"/>`
    + `<text class="lg-left-cap" x="94" y="158" text-anchor="middle" fill="#385b43" font-size="10.2" font-weight="600"></text>`
    // Right panel: Side-view cup (centered cleanly at x=295) + height badge strictly inside x=200..244
    + `<g class="lg-side-cup" transform="rotate(0 295 137)">`
    + `<path d="M338 98 C351 98 353 119 334 122" fill="none" stroke="#b9c0b0" stroke-width="3.4" stroke-linecap="round"/>`
    + `<g clip-path="url(#lg-cup-clip-${uid})">`
    + `<rect class="lg-liq-rect" x="244" y="108" width="102" height="44" fill="#9c724d" opacity="0.34"/>`
    + `<rect class="lg-foam-cap" x="244" y="104" width="102" height="5" fill="#fffef9" opacity="0"/>`
    + `</g>`
    + `<path d="M250 88 L259 131 Q295 142 331 131 L340 88" fill="none" stroke="#385b43" stroke-width="2.2" stroke-linejoin="round" stroke-linecap="round"/>`
    + `<line x1="267" y1="139" x2="323" y2="139" stroke="#c2c7b8" stroke-width="2.5" stroke-linecap="round"/>`
    + `</g>`
    + `<path class="lg-stream" d="M295 50 L295 110" fill="none" stroke="#fffef9" stroke-width="3.2" stroke-linecap="round"/>`
    + `<path class="lg-stream-core" d="M295 50 L295 110" fill="none" stroke="#d5cab4" stroke-width="1.1" stroke-dasharray="3 3" stroke-linecap="round"/>`
    + `<line class="lg-h-line" x1="204" y1="50" x2="204" y2="106" stroke="#c27d38" stroke-width="1.4" stroke-dasharray="2.5 2"/>`
    + `<text class="lg-h-txt" x="209" y="80" text-anchor="start" fill="#9a5b2c" font-size="9.5" font-weight="700">高 5cm</text>`
    + `<g class="lg-pitcher" transform="translate(0 0)">`
    + `<path d="M295 50 L307 38 L341 36 L347 57 L311 59 Z" fill="#fffef9" stroke="#385b43" stroke-width="2" stroke-linejoin="round"/>`
    + `<path d="M342 40 C353 40 353 54 345 54" fill="none" stroke="#385b43" stroke-width="2" stroke-linecap="round"/>`
    + `</g>`
    + `<text class="lg-right-cap" x="284" y="158" text-anchor="middle" fill="#385b43" font-size="10.2" font-weight="600"></text>`;

  const swirlLayer = svg.querySelector('.lg-swirl-layer');
  const foamLayer = svg.querySelector('.lg-foam-layer');
  const pathLayer = svg.querySelector('.lg-path-layer');
  const cutLine = svg.querySelector('.lg-cut-line');
  const dotHalo = svg.querySelector('.lg-dot-halo');
  const dotCore = svg.querySelector('.lg-dot-core');
  const leftCap = svg.querySelector('.lg-left-cap');
  const sideCup = svg.querySelector('.lg-side-cup');
  const liqRect = svg.querySelector('.lg-liq-rect');
  const foamCap = svg.querySelector('.lg-foam-cap');
  const stream = svg.querySelector('.lg-stream');
  const streamCore = svg.querySelector('.lg-stream-core');
  const hLine = svg.querySelector('.lg-h-line');
  const hTxt = svg.querySelector('.lg-h-txt');
  const pitcher = svg.querySelector('.lg-pitcher');
  const rightCap = svg.querySelector('.lg-right-cap');

  const cueEl = element('p', 'latte-coach-cue');

  function stepCueText(idx) {
    if (idx === 0) {
      return `第 1 步融合（至 ${Math.round(startFill / 10)} 分满）：${nd.milk_tip || '奶缸抬高约 5cm 细流画圈，让奶液穿透油脂充分融合且不翻白。'}`;
    }
    if (idx === 1) {
      return `第 2 步起图（${pInfo.name}）：${nd.pour_tip || pInfo.step2Cue}`;
    }
    return `第 3 步收尾拉断：${nd.focus || '九分满先停推、垂直抬高缸嘴至约 5cm，保持细流正中干脆切过。'}`;
  }

  function paint(stageIdx, progress) {
    const p = Math.max(0, Math.min(1, progress));
    tabBtns.forEach((b, i) => {
      b.classList.toggle('selected', i === stageIdx);
      b.setAttribute('aria-pressed', String(i === stageIdx));
    });

    // Left panel: top-down animation
    swirlLayer.setAttribute('opacity', stageIdx === 0 ? '1' : '0.16');
    const foamScale = stageIdx === 0 ? 0.01 : (stageIdx === 1 ? _lerp(0.28, 1, p) : 1);
    const foamOp = stageIdx === 0 ? '0' : (stageIdx === 1 ? _lerp(0.35, 0.96, p).toFixed(2) : '0.96');
    foamLayer.setAttribute('opacity', foamOp);
    foamLayer.setAttribute('transform', `translate(92 86) scale(${foamScale.toFixed(3)}) translate(-92 -86)`);
    pathLayer.setAttribute('opacity', stageIdx === 1 ? '0.95' : (stageIdx === 2 ? '0.2' : '0'));
    cutLine.setAttribute('opacity', stageIdx === 2 ? '1' : '0.18');
    if (stageIdx === 2) {
      const cp = Math.max(0.06, _step3CutProgress(p));
      cutLine.setAttribute('x2', _lerp(pInfo.cutX1, pInfo.cutX2, cp).toFixed(1));
      cutLine.setAttribute('y2', _lerp(pInfo.cutY1, pInfo.cutY2, cp).toFixed(1));
    } else {
      cutLine.setAttribute('x2', String(pInfo.cutX2));
      cutLine.setAttribute('y2', String(pInfo.cutY2));
    }

    const [dx, dy] = _topDotPos(g, stageIdx, p);
    const dotColor = stageIdx === 2 ? '#c27d38' : '#2f6642';
    dotHalo.setAttribute('cx', dx.toFixed(1));
    dotHalo.setAttribute('cy', dy.toFixed(1));
    dotHalo.setAttribute('fill', dotColor);
    dotCore.setAttribute('cx', dx.toFixed(1));
    dotCore.setAttribute('cy', dy.toFixed(1));
    dotCore.setAttribute('fill', dotColor);

    const leftCaps = [
      `画圈融合至 ${Math.round(startFill / 10)} 分满`,
      g === 'heart' || g === 'base'
        ? `${pInfo.name} · 贴面定点撑圆`
        : `${pInfo.name} · 贴面起白推形`,
      g === 'swan'
        ? '头部原地轻抬 · 喙尖收口'
        : '原地抬高细流 · 向下一次拉断',
    ];
    leftCap.textContent = leftCaps[stageIdx];

    // Right panel: cup tilt, fill level, pitcher height & stream thickness
    const startFrac = startFill / 100;
    let fillFrac, tiltDeg, spoutY, streamW, hLabel;
    if (stageIdx === 0) {
      fillFrac = _lerp(0.26, startFrac, p);
      tiltDeg = _lerp(-24, -18, p);
      spoutY = 44;
      streamW = 2.4;
      hLabel = '高 5cm';
    } else if (stageIdx === 1) {
      fillFrac = _lerp(startFrac, 0.86, p);
      tiltDeg = _lerp(-18, -4, p);
      spoutY = _lerp(72, 66, p);
      streamW = 5.2;
      hLabel = '贴 1cm';
    } else {
      const liftP = Math.min(1, p / 0.28);
      fillFrac = _lerp(0.86, 0.94, p);
      tiltDeg = _lerp(-4, 0, liftP);
      spoutY = _lerp(66, 40, liftP);
      streamW = _lerp(4.2, 1.9, liftP);
      hLabel = '抬 5cm';
    }

    const liqY = _lerp(133, 90, fillFrac);
    sideCup.setAttribute('transform', `rotate(${tiltDeg.toFixed(1)} 295 137)`);
    liqRect.setAttribute('y', liqY.toFixed(1));
    liqRect.setAttribute('height', (143 - liqY).toFixed(1));
    foamCap.setAttribute('y', (liqY - 2).toFixed(1));
    foamCap.setAttribute('opacity', stageIdx === 0 ? '0' : '0.92');

    const pitcherDy = spoutY - 50;
    // Physically locked to top-down dy: smaller y (toward 12 o'clock) => right (+dx); larger y (toward 6 o'clock) => left (-dx).
    // Guarantees ZERO horizontal teleport between Step 2 end and Step 3 start!
    const pitcherDx = stageIdx === 0
      ? Math.max(-8, Math.min(8, (86 - dy) * 0.28))
      : Math.max(-15, Math.min(13, (86 - dy) * 0.42));
    pitcher.setAttribute('transform', `translate(${pitcherDx.toFixed(1)} ${pitcherDy.toFixed(1)})`);

    const sx = (295 + pitcherDx).toFixed(1);
    const sy1 = spoutY.toFixed(1);
    const sy2 = Math.max(spoutY + 6, liqY + 2).toFixed(1);
    stream.setAttribute('d', `M${sx} ${sy1} L${sx} ${sy2}`);
    stream.setAttribute('stroke-width', streamW.toFixed(1));
    streamCore.setAttribute('d', `M${sx} ${sy1} L${sx} ${sy2}`);

    hLine.setAttribute('y1', sy1);
    hLine.setAttribute('y2', sy2);
    hTxt.setAttribute('y', ((spoutY + Number(sy2)) / 2 + 3).toFixed(1));
    hTxt.textContent = hLabel;

    const meta = LATTE_STAGE_META[stageIdx];
    rightCap.textContent = `${meta.heightTxt} · ${meta.flowTxt}`;
    cueEl.textContent = stepCueText(stageIdx);
  }

  function stopPlay() {
    playing = false;
    cancelAnimationFrame(rafId);
    playBtn.textContent = '演示动画';
    playBtn.classList.remove('active-cmp');
  }

  function tick(ts) {
    if (!playing || !box.isConnected) {
      stopPlay();
      return;
    }
    const elapsed = (ts - startTs) % TOTAL_MS;
    const idx = Math.min(2, Math.floor(elapsed / STEP_MS));
    const localP = (elapsed - idx * STEP_MS) / STEP_MS;
    activeStep = idx;
    paint(idx, localP);
    rafId = requestAnimationFrame(tick);
  }

  playBtn.addEventListener('click', () => {
    if (playing) {
      stopPlay();
      return;
    }
    if (reduceMotion) {
      activeStep = (activeStep + 1) % 3;
      paint(activeStep, 0.8);
      return;
    }
    playing = true;
    startTs = performance.now() - activeStep * STEP_MS;
    playBtn.textContent = '暂停演示';
    playBtn.classList.add('active-cmp');
    rafId = requestAnimationFrame(tick);
  });

  paint(activeStep, 0.82);
  box.append(head, tabs, svg, cueEl);
  return box;
}
