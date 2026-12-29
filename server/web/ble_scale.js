'use strict';

const BOOKOO_SVC_UUID = 0x0FFE;
const BOOKOO_WEIGHT_UUID = 0xFF11;
const BOOKOO_CMD_UUID = 0xFF12;
const BOOKOO_TARE_CMD = new Uint8Array([0x03, 0x0A, 0x01, 0x00, 0x00, 0x08]);
const BOOKOO_STOP_TIMER_CMD = new Uint8Array([0x03, 0x0A, 0x05, 0x00, 0x00, 0x0C]);

// Timemore Black Mirror Open Protocol (DOT TES017 / Basic 3 Link TES016)
const TIMEMORE_OPEN_SVC_UUID = 0xFFF0;
const TIMEMORE_OPEN_NOTIFY_UUID = 0xFFF1;
const TIMEMORE_OPEN_WRITE_UUID = 0xFFF2;
// Timemore Classic Black Mirror (Single / Dual Sensor)
const TIMEMORE_CLASSIC_SVC_UUID = 0x181D;
const TIMEMORE_CLASSIC_WEIGHT_UUID = 0x2A9D;
const TIMEMORE_CLASSIC_CMD_UUID = '553f4e49-bf21-4468-9c6c-0e4fb5b17697';

function _crc16Modbus(bytes, len = bytes.length) {
  let crc = 0xFFFF;
  for (let i = 0; i < len; i++) {
    crc ^= bytes[i];
    for (let j = 0; j < 8; j++) crc = (crc & 1) ? ((crc >> 1) ^ 0xA001) : (crc >> 1);
  }
  return crc & 0xFFFF;
}

function buildTimemoreOpenCmd(opcode, cmd, payload = []) {
  const plen = payload.length;
  const out = new Uint8Array(6 + plen + 2);
  out[0] = 0xA5; out[1] = 0x5A;
  out[2] = opcode & 0xFF; out[3] = cmd & 0xFF;
  out[4] = (plen >> 8) & 0xFF; out[5] = plen & 0xFF;
  for (let i = 0; i < plen; i++) out[6 + i] = payload[i] & 0xFF;
  const crc = _crc16Modbus(out, 6 + plen);
  out[6 + plen] = (crc >> 8) & 0xFF;
  out[7 + plen] = crc & 0xFF;
  return out;
}

const TIMEMORE_OPEN_TARE_CMD = buildTimemoreOpenCmd(0x03, 0x0D);
const TIMEMORE_OPEN_STOP_CMD = buildTimemoreOpenCmd(0x03, 0x02, [0x02]);
const TIMEMORE_OPEN_BAT_READ_CMD = buildTimemoreOpenCmd(0x02, 0x05);
const TIMEMORE_CLASSIC_TARE_CMD = new Uint8Array([0x00]);
const TIMEMORE_CLASSIC_STOP_CMD = new Uint8Array([0x09]);

const bleState = {
  device: null,
  server: null,
  protocol: 'bookoo', // 'bookoo' | 'timemore_open' | 'timemore_classic'
  weightChar: null,
  cmdChar: null,
  connected: false,
  connecting: false,
  deviceName: '',
  batteryPct: null,
  weightCg: 0,
  flowCgps: 0,
  timerMs: 0,
  lastTimerMs: null,
  scaleTickBaseMs: null,
  scaleTickBaseAt: 0,
  lastWeightAt: 0,
  lastWeightCgForFlow: null,
  lastRxAt: 0,
  recording: false,
  manualRecStartAt: 0,
  _onDisc: null,
  _onWeight: null,
  _onCmd: null,
  rawPoints: [],
  points: [],
  trimStartIdx: 0,
  trimEndIdx: -1,
  scrubIdx: -1,
  trimDrag: null,
  peakWeightCg: 0,
  dropSinceAt: 0,
  settled: false,
  detectedDoseG: null,
  doseArmed: false,
  platStartAt: 0,
  platMin: 0,
  platMax: 0,
  saving: false,
};

function _toU8(input) {
  if (ArrayBuffer.isView(input)) return new Uint8Array(input.buffer, input.byteOffset, input.byteLength);
  if (typeof input === 'string' && input.length >= 4 && input.length % 2 === 0 && /^[0-9a-f]+$/i.test(input)) {
    const out = new Uint8Array(input.length / 2);
    for (let i = 0; i < out.length; i++) out[i] = parseInt(input.slice(i * 2, i * 2 + 2), 16);
    return out;
  }
  return null;
}

function decodeTimemoreOpenFrame(input) {
  const b = _toU8(input);
  if (!b || b.length < 8 || b[0] !== 0xA5 || b[1] !== 0x5A) return null;
  const opcode = b[2];
  const cmd = b[3];
  const plen = (b[4] << 8) | b[5];
  if (b.length < 6 + plen + 2) return null;
  const rxCrc = (b[6 + plen] << 8) | b[7 + plen];
  if (rxCrc !== 0 && rxCrc !== _crc16Modbus(b, 6 + plen)) return null;
  const dv = new DataView(b.buffer, b.byteOffset, b.byteLength);
  if (opcode === 0x01 && cmd === 0x01 && plen >= 9) {
    const wDeci = dv.getInt32(6, false);
    const fDeci = dv.getInt16(10, false);
    const timerS = dv.getUint16(12, false);
    if (b[14] === 1) return null; // overload
    return {
      kind: 'weight',
      timer_ms: timerS * 1000,
      weight_cg: wDeci * 10,
      flow_cgps: fDeci * 10,
      battery_pct: bleState.batteryPct,
    };
  }
  if (opcode === 0x01 && cmd === 0x02 && plen >= 1) {
    const st = b[6];
    // 1=start, 2=pause, 3=reset
    return {kind: 'event', event: st === 1 ? 1 : 0, timer_ms: bleState.timerMs};
  }
  if ((opcode === 0x01 || opcode === 0x02) && cmd === 0x05 && plen >= 2) {
    return {kind: 'battery', battery_pct: Math.max(0, Math.min(100, b[7]))};
  }
  return null;
}

function decodeTimemoreClassicFrame(input) {
  const b = _toU8(input);
  if (!b || b.length < 4) return null;
  const dv = new DataView(b.buffer, b.byteOffset, b.byteLength);
  const wDeci = dv.getInt16(1, true);
  const wCg = wDeci * 10;
  const now = Date.now();
  let fCgps = 0;
  if (bleState.lastWeightAt && bleState.lastWeightCgForFlow != null) {
    const dt = (now - bleState.lastWeightAt) / 1000;
    if (dt >= 0.05 && dt <= 2.5) {
      fCgps = Math.round((wCg - bleState.lastWeightCgForFlow) / dt);
    }
  }
  bleState.lastWeightAt = now;
  bleState.lastWeightCgForFlow = wCg;
  return {
    kind: 'weight',
    timer_ms: bleState.recording && bleState.manualRecStartAt ? Math.max(0, now - bleState.manualRecStartAt) : 0,
    weight_cg: wCg,
    flow_cgps: fCgps,
    battery_pct: bleState.batteryPct,
  };
}

function decodeBookooFrame(input) {
  let b;
  if (input instanceof DataView) {
    b = new Uint8Array(input.buffer, input.byteOffset, input.byteLength);
  } else if (input instanceof Uint8Array) {
    b = input;
  } else if (typeof input === 'string' && input.length === 40) {
    b = new Uint8Array(20);
    for (let i = 0; i < 20; i++) b[i] = parseInt(input.slice(i * 2, i * 2 + 2), 16);
  } else {
    return null;
  }
  if (b.length !== 20 || b[0] !== 0x03) return null;
  let chk = 0;
  for (let i = 0; i < 20; i++) chk ^= b[i];
  if (chk !== 0) return null;

  const u24 = off => (b[off] << 16) | (b[off + 1] << 8) | b[off + 2];
  const u16 = off => (b[off] << 8) | b[off + 1];
  const signVal = (signOff, val) => (b[signOff] === 0x2D ? -val : (b[signOff] === 0x2B ? val : null));

  const kind = b[1];
  if (kind === 0x0B) {
    if ((b[5] !== 1 && b[5] !== 2) || b[13] > 100) return null;
    const w = signVal(6, u24(7));
    const f = signVal(10, u16(11));
    if (w == null || f == null) return null;
    return {kind: 'weight', timer_ms: u24(2), weight_cg: w, flow_cgps: f, battery_pct: b[13]};
  }
  if (kind === 0x0D) {
    if (b[2] > 4) return null;
    return {kind: 'event', event: b[2], timer_ms: u24(3)};
  }
  if (kind === 0x0F) {
    const p = signVal(2, u24(3));
    return p == null ? null : {kind: 'powder', powder_cg: p};
  }
  return null;
}

function isWebBluetoothSupported() {
  return typeof navigator !== 'undefined' && Boolean(navigator.bluetooth && navigator.bluetooth.requestDevice);
}

function _trackBlePrebrewDose(wCg, fCgps, now) {
  if (Math.abs(wCg) <= 150) {
    bleState.doseArmed = true;
    bleState.platStartAt = 0;
    return;
  }
  if (wCg < -150 || wCg >= 5500) {
    bleState.doseArmed = false;
    bleState.platStartAt = 0;
    return;
  }
  if (!bleState.doseArmed) return;
  if (wCg >= 500 && wCg <= 4500 && Math.abs(fCgps) <= 100) {
    if (!bleState.platStartAt) {
      bleState.platStartAt = now;
      bleState.platMin = wCg;
      bleState.platMax = wCg;
    } else {
      bleState.platMin = Math.min(bleState.platMin, wCg);
      bleState.platMax = Math.max(bleState.platMax, wCg);
      if (bleState.platMax - bleState.platMin > 40) {
        bleState.platStartAt = now;
        bleState.platMin = wCg;
        bleState.platMax = wCg;
      } else if (now - bleState.platStartAt >= 1200) {
        bleState.detectedDoseG = Math.round(wCg / 10) / 10;
        if ($('tm-dose')) $('tm-dose').value = String(bleState.detectedDoseG);
      }
    }
  } else {
    bleState.platStartAt = 0;
  }
}

function _computeAutoLiftoffEndIdx(pts) {
  if (pts.length < 3) return Math.max(0, pts.length - 1);
  let cut = pts.length - 1;
  const post = pts.filter(p => p[0] >= 5000);
  if (post.length) {
    const peak = Math.max(...post.map(p => p[1]));
    if (peak >= 3000) {
      const thresh = peak - 5000;
      if (pts[cut][1] <= thresh) {
        while (cut > 0 && (pts[cut][0] < 5000 || pts[cut][1] < thresh)) cut--;
      }
    }
  }
  // Also strip stop-button finger press upward impulse in the last 600ms (>=3g at >=22g/s)
  const lastT = pts[cut][0];
  if (cut >= 3 && lastT >= 10000) {
    let imp = -1;
    for (let i = cut; i > 0; i--) {
      if (pts[i][0] < lastT - 600) break;
      const dt = Math.max(50, pts[i][0] - pts[i - 1][0]);
      const dw = pts[i][1] - pts[i - 1][1];
      if (dw >= 300 && (dw * 1000) / dt >= 2200) { imp = i; break; }
    }
    if (imp > 0) {
      let j = imp - 1;
      while (j > 0 && pts[j][0] >= lastT - 1200 && (pts[j][1] - pts[j - 1][1]) >= 25) j--;
      if (pts[j][1] >= 3000 && pts[cut][1] - pts[j][1] >= 300) cut = j;
    }
  }
  return Math.max(1, cut);
}

function _trimBleLiftoff(pts) {
  if (pts.length < 3) return pts;
  return pts.slice(0, _computeAutoLiftoffEndIdx(pts) + 1);
}

function _getBleTrimmedPoints() {
  const raw = bleState.rawPoints;
  if (!raw.length) return [];
  if (bleState.recording) return raw;
  const lo = Math.max(0, Math.min(raw.length - 1, bleState.trimStartIdx || 0));
  const hi = bleState.trimEndIdx >= lo ? Math.min(raw.length - 1, bleState.trimEndIdx) : raw.length - 1;
  const slice = raw.slice(lo, hi + 1);
  if (slice.length < 2) return slice;
  const t0 = slice[0][0];
  return t0 > 0 ? slice.map(p => [Math.max(0, p[0] - t0), p[1], p[2]]) : slice;
}

function _syncBleTrimSlice() {
  bleState.points = _getBleTrimmedPoints();
}

function _handleDecodedFrame(frame) {
  if (!frame) return;
  const now = Date.now();
  bleState.lastRxAt = now;

  if (frame.kind === 'battery' && Number.isFinite(frame.battery_pct)) {
    bleState.batteryPct = frame.battery_pct;
    renderBleUI();
    return;
  }

  if (frame.kind === 'powder' && frame.powder_cg >= 500 && frame.powder_cg <= 4500) {
    bleState.detectedDoseG = Math.round(frame.powder_cg / 10) / 10;
    if ($('tm-dose')) $('tm-dose').value = String(bleState.detectedDoseG);
    renderBleUI();
    return;
  }

  if (frame.kind === 'event') {
    if (frame.event === 1 && !bleState.recording) {
      _startBleRecording(false);
    } else if (frame.event === 0 && bleState.recording) {
      _finishBleRecording(false);
    }
    renderBleUI();
    return;
  }

  if (frame.kind !== 'weight') return;
  bleState.weightCg = frame.weight_cg;
  bleState.flowCgps = frame.flow_cgps;
  if (frame.battery_pct != null) bleState.batteryPct = frame.battery_pct;

  const prevT = bleState.lastTimerMs;
  const t = frame.timer_ms;
  const timerReset = prevT != null && t < prevT;
  const timerRising = prevT != null && t > prevT;
  bleState.lastTimerMs = t;

  if (timerReset && bleState.recording && !bleState.manualRecStartAt) {
    _finishBleRecording(false);
  }
  if (!bleState.recording && t === 0) {
    _trackBlePrebrewDose(frame.weight_cg, frame.flow_cgps, now);
  }
  if (!bleState.recording && timerRising && !bleState.settled) {
    _startBleRecording(false);
  }
  if (t === 0 && bleState.settled) {
    bleState.settled = false;
  }

  if (bleState.recording) {
    let recT;
    if (bleState.manualRecStartAt) {
      recT = Math.max(0, now - bleState.manualRecStartAt);
    } else if (bleState.protocol === 'timemore_open') {
      if (bleState.scaleTickBaseMs !== t) {
        bleState.scaleTickBaseMs = t;
        bleState.scaleTickBaseAt = now;
      }
      recT = t + Math.min(950, Math.max(0, now - bleState.scaleTickBaseAt));
    } else {
      recT = t;
    }
    const lastPt = bleState.rawPoints[bleState.rawPoints.length - 1];
    if (lastPt && recT <= lastPt[0]) {
      if (frame.weight_cg !== lastPt[1]) {
        recT = lastPt[0] + 100;
      } else {
        bleState.timerMs = Math.max(bleState.timerMs, recT);
        renderBleUI();
        return;
      }
    }
    bleState.timerMs = recT;
    bleState.rawPoints.push([recT, frame.weight_cg, frame.flow_cgps]);
    if (bleState.rawPoints.length > 3600) bleState.rawPoints.shift();
    bleState.trimStartIdx = 0;
    bleState.trimEndIdx = bleState.rawPoints.length - 1;
    _syncBleTrimSlice();
    if (recT >= 20000) {
      if (frame.weight_cg > bleState.peakWeightCg) {
        bleState.peakWeightCg = frame.weight_cg;
        bleState.dropSinceAt = 0;
      } else if (bleState.peakWeightCg >= 6000 && frame.weight_cg <= bleState.peakWeightCg - 6500) {
        if (!bleState.dropSinceAt) bleState.dropSinceAt = now;
        else if (now - bleState.dropSinceAt >= 1200) {
          _finishBleRecording(true);
        }
      } else {
        bleState.dropSinceAt = 0;
      }
    }
  } else {
    bleState.timerMs = t;
  }
  renderBleUI();
}

function _startBleRecording(manual) {
  bleState.recording = true;
  bleState.settled = false;
  bleState.manualRecStartAt = manual ? Date.now() : 0;
  bleState.scaleTickBaseMs = null;
  bleState.scaleTickBaseAt = 0;
  bleState.rawPoints = [[0, Math.max(0, bleState.weightCg), 0]];
  bleState.trimStartIdx = 0;
  bleState.trimEndIdx = 0;
  bleState.scrubIdx = -1;
  _syncBleTrimSlice();
  bleState.peakWeightCg = Math.max(0, bleState.weightCg);
  bleState.dropSinceAt = 0;
  if (typeof _acquireTimerWakeLock === 'function') _acquireTimerWakeLock();
  renderBleUI();
}

function _finishBleRecording(autoLiftoff) {
  if (!bleState.recording) return;
  bleState.recording = false;
  bleState.manualRecStartAt = 0;
  bleState.settled = true;
  bleState.trimStartIdx = 0;
  bleState.trimEndIdx = _computeAutoLiftoffEndIdx(bleState.rawPoints);
  bleState.scrubIdx = -1;
  _syncBleTrimSlice();
  if (typeof _releaseTimerWakeLock === 'function') _releaseTimerWakeLock();
  renderBleUI();
  const last = bleState.points[bleState.points.length - 1];
  if (autoLiftoff && last && last[0] >= 15000 && last[1] >= 3000) {
    stopBleScaleTimer();
    toast('已自动停表，可裁剪或直接保存');
  }
}

function _resetBleRecording() {
  bleState.recording = false;
  bleState.manualRecStartAt = 0;
  bleState.scaleTickBaseMs = null;
  bleState.scaleTickBaseAt = 0;
  bleState.settled = false;
  bleState.rawPoints = [];
  bleState.points = [];
  bleState.trimStartIdx = 0;
  bleState.trimEndIdx = -1;
  bleState.scrubIdx = -1;
  bleState.peakWeightCg = 0;
  bleState.dropSinceAt = 0;
  bleState.timerMs = 0;
  if (typeof _releaseTimerWakeLock === 'function') _releaseTimerWakeLock();
  renderBleUI();
}

function _bleFmtSec(ms) {
  const s = Math.max(0, Math.floor(ms / 1000));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
}

function _renderBleSparkline() {
  const svg = $('ble-live-svg');
  if (!svg) return;
  const pts = bleState.rawPoints;
  const W = 560, H = 176, padL = 36, padR = 32, padT = 18, padB = 24;
  const plotW = W - padL - padR;
  const plotH = H - padT - padB;

  const recipeMarks = typeof _getTimerRecipeMarks === 'function' ? _getTimerRecipeMarks() : [];
  const targetDurMs = (typeof _targetDurationSec === 'function' ? _targetDurationSec() : 150) * 1000;
  const targetWaterCg = (typeof _targetTotalWater === 'function' ? _targetTotalWater() : 240) * 100;

  if (pts.length < 2) {
    svg.innerHTML =
      `<line x1="${padL}" y1="${H - padB}" x2="${W - padR}" y2="${H - padB}" stroke="#d8dad0" stroke-dasharray="3 4"/>`
      + `<text x="${W / 2}" y="${H / 2 + 4}" text-anchor="middle" fill="#8b8e83" font-size="12">开秤计时或点「开始录制」实时绘曲线</text>`;
    if ($('ble-scrub-readout')) $('ble-scrub-readout').textContent = recipeMarks.length ? `参考配方 ${(targetWaterCg / 100).toFixed(0)}g` : '';
    if ($('ble-trim-bar')) $('ble-trim-bar').hidden = true;
    return;
  }

  const maxT = Math.max(15000, pts[pts.length - 1][0], bleState.recording ? targetDurMs : pts[pts.length - 1][0]);
  const maxWeightCg = Math.max(5000, ...pts.map(p => p[1]), recipeMarks.length ? targetWaterCg : 0) * 1.1;
  const maxFlowCgps = Math.max(600, ...pts.map(p => Math.max(0, p[2]))) * 1.15;

  const sx = t => padL + (Math.max(0, Math.min(maxT, t)) / maxT) * plotW;
  const syW = wcg => padT + plotH - (Math.max(0, Math.min(maxWeightCg, wcg)) / maxWeightCg) * plotH;
  const syF = fcg => padT + plotH - (Math.max(0, Math.min(maxFlowCgps, fcg)) / maxFlowCgps) * plotH;

  let html = `<defs><linearGradient id="ble-area-g" x1="0" y1="0" x2="0" y2="1">`
    + `<stop offset="0%" stop-color="#385b43" stop-opacity="0.22"/>`
    + `<stop offset="100%" stop-color="#385b43" stop-opacity="0.01"/>`
    + `</linearGradient></defs>`;

  // Grid & axes
  const maxG = Math.round(maxWeightCg / 100);
  const yStep = maxG > 450 ? 150 : (maxG > 260 ? 100 : 60);
  for (let g = 0; g <= maxG; g += yStep) {
    const yy = syW(g * 100).toFixed(1);
    html += `<line x1="${padL}" y1="${yy}" x2="${W - padR}" y2="${yy}" stroke="#e7e5db" stroke-dasharray="${g === 0 ? '' : '3 3'}"/>`;
    html += `<text x="${padL - 5}" y="${(Number(yy) + 3.5).toFixed(1)}" text-anchor="end" fill="#8b8e82" font-size="9.5" font-family="Georgia,serif">${g}</text>`;
  }
  const topFlowGps = (maxFlowCgps / 100).toFixed(0);
  html += `<text x="${W - padR + 5}" y="${padT + 4}" text-anchor="start" fill="#c27d38" font-size="9" font-family="Georgia,serif">${topFlowGps}g/s</text>`;
  for (const frac of [0, 0.33, 0.66, 1]) {
    const ms = Math.round(maxT * frac);
    const xx = sx(ms).toFixed(1);
    html += `<text x="${xx}" y="${H - 6}" text-anchor="${frac === 0 ? 'start' : (frac === 1 ? 'end' : 'middle')}" fill="#8b8e82" font-size="9.5" font-family="Georgia,serif">${_bleFmtSec(ms)}</text>`;
  }

  // Recipe target ghost curve overlay (prefer exact structured timeline timestamps when available)
  const recipeTl = typeof _getTimerRecipeTimeline === 'function' ? _getTimerRecipeTimeline() : [];
  if (recipeTl.length) {
    let gd = `M${sx(0).toFixed(1)} ${syW(0).toFixed(1)}`;
    let prevG = 0;
    for (const seg of recipeTl) {
      gd += ` L${sx(seg.start_s * 1000).toFixed(1)} ${syW(prevG * 100).toFixed(1)} L${sx(seg.pour_end_s * 1000).toFixed(1)} ${syW(seg.target_g * 100).toFixed(1)}`;
      if (seg.hold_end_s > seg.pour_end_s) {
        gd += ` L${sx(seg.hold_end_s * 1000).toFixed(1)} ${syW(seg.target_g * 100).toFixed(1)}`;
      }
      prevG = seg.target_g;
    }
    const lastHoldMs = recipeTl[recipeTl.length - 1].hold_end_s * 1000;
    if (targetDurMs > lastHoldMs) {
      gd += ` L${sx(Math.min(maxT, targetDurMs)).toFixed(1)} ${syW(prevG * 100).toFixed(1)}`;
    }
    html += `<path d="${gd}" fill="none" stroke="#9aa896" stroke-width="1.5" stroke-dasharray="5 4"/>`;
  } else if (recipeMarks.length) {
    const ghostDur = Math.max(30000, targetDurMs * 0.78);
    const segSpan = ghostDur / recipeMarks.length;
    let gd = `M${sx(0).toFixed(1)} ${syW(0).toFixed(1)}`;
    let prevG = 0;
    recipeMarks.forEach((mg, i) => {
      const t0 = i * segSpan;
      const t1 = Math.min(ghostDur, t0 + Math.max(5000, segSpan * 0.55));
      gd += ` L${sx(t0).toFixed(1)} ${syW(prevG * 100).toFixed(1)} L${sx(t1).toFixed(1)} ${syW(mg * 100).toFixed(1)}`;
      prevG = mg;
    });
    gd += ` L${sx(Math.min(maxT, targetDurMs)).toFixed(1)} ${syW(prevG * 100).toFixed(1)}`;
    html += `<path d="${gd}" fill="none" stroke="#9aa896" stroke-width="1.5" stroke-dasharray="5 4"/>`;
  }

  // Weight & Flow paths
  let dW = '', dF = '';
  const step = Math.max(1, Math.ceil(pts.length / 220));
  for (let i = 0; i < pts.length; i += step) {
    const p = pts[i];
    const px = sx(p[0]).toFixed(1);
    dW += (i === 0 ? 'M' : 'L') + px + ' ' + syW(p[1]).toFixed(1) + ' ';
    dF += (i === 0 ? 'M' : 'L') + px + ' ' + syF(Math.max(0, p[2])).toFixed(1) + ' ';
  }
  const last = pts[pts.length - 1];
  const lx = sx(last[0]).toFixed(1), ly = syW(last[1]).toFixed(1);
  dW += `L${lx} ${ly}`;
  dF += `L${lx} ${syF(Math.max(0, last[2])).toFixed(1)}`;
  const area = `${dW} L${lx} ${(padT + plotH).toFixed(1)} L${sx(pts[0][0]).toFixed(1)} ${(padT + plotH).toFixed(1)} Z`;

  html += `<path d="${area}" fill="url(#ble-area-g)"/>`;
  html += `<path d="${dF}" fill="none" stroke="#c27d38" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round" opacity="0.82"/>`;
  html += `<path d="${dW}" fill="none" stroke="#385b43" stroke-width="2.3" stroke-linecap="round" stroke-linejoin="round"/>`;
  html += `<circle cx="${lx}" cy="${ly}" r="3.8" fill="#385b43" stroke="#fffef9" stroke-width="1.5"/>`;

  // Trim regions & draggable handles when recording stopped
  const showTrim = !bleState.recording && pts.length >= 2;
  const lo = Math.max(0, Math.min(pts.length - 2, bleState.trimStartIdx || 0));
  const hi = bleState.trimEndIdx > lo ? Math.min(pts.length - 1, bleState.trimEndIdx) : pts.length - 1;
  if (showTrim) {
    const xLo = sx(pts[lo][0]);
    const xHi = sx(pts[hi][0]);
    if (xLo > padL + 1) {
      html += `<rect x="${padL}" y="${padT}" width="${(xLo - padL).toFixed(1)}" height="${plotH}" fill="#292e25" opacity="0.1"/>`;
    }
    if (xHi < W - padR - 1) {
      html += `<rect x="${xHi.toFixed(1)}" y="${padT}" width="${(W - padR - xHi).toFixed(1)}" height="${plotH}" fill="#292e25" opacity="0.1"/>`;
    }
    html += `<g class="ble-trim-handle" data-trim="start">`
      + `<line x1="${xLo.toFixed(1)}" y1="${padT}" x2="${xLo.toFixed(1)}" y2="${padT + plotH}" stroke="#385b43" stroke-width="2"/>`
      + `<rect x="${(xLo - 11).toFixed(1)}" y="${padT - 13}" width="22" height="15" rx="7.5" fill="#385b43"/>`
      + `<text x="${xLo.toFixed(1)}" y="${padT - 2.5}" text-anchor="middle" fill="#fffef9" font-size="9" font-weight="700">起</text>`
      + `<rect x="${(xLo - 14).toFixed(1)}" y="${padT - 14}" width="28" height="${plotH + 16}" fill="transparent"/>`
      + `</g>`;
    html += `<g class="ble-trim-handle" data-trim="end">`
      + `<line x1="${xHi.toFixed(1)}" y1="${padT}" x2="${xHi.toFixed(1)}" y2="${padT + plotH}" stroke="#c27d38" stroke-width="2"/>`
      + `<rect x="${(xHi - 11).toFixed(1)}" y="${padT - 13}" width="22" height="15" rx="7.5" fill="#c27d38"/>`
      + `<text x="${xHi.toFixed(1)}" y="${padT - 2.5}" text-anchor="middle" fill="#fffef9" font-size="9" font-weight="700">止</text>`
      + `<rect x="${(xHi - 14).toFixed(1)}" y="${padT - 14}" width="28" height="${plotH + 16}" fill="transparent"/>`
      + `</g>`;
  }

  // Interactive scrub marker
  const sIdx = bleState.scrubIdx >= 0 && bleState.scrubIdx < pts.length ? bleState.scrubIdx : -1;
  if (sIdx >= 0) {
    const sp = pts[sIdx];
    const xS = sx(sp[0]).toFixed(1);
    html += `<line x1="${xS}" y1="${padT}" x2="${xS}" y2="${padT + plotH}" stroke="#292e25" stroke-width="1.1" stroke-dasharray="2.5 2.5" opacity="0.55"/>`;
    html += `<circle cx="${xS}" cy="${syW(sp[1]).toFixed(1)}" r="4.6" fill="#385b43" stroke="#fffef9" stroke-width="1.8"/>`;
    html += `<circle cx="${xS}" cy="${syF(Math.max(0, sp[2])).toFixed(1)}" r="3.6" fill="#c27d38" stroke="#fffef9" stroke-width="1.4"/>`;
  }

  svg.innerHTML = html;
  svg._bounds = {W, H, padL, padR, padT, padB, plotW, plotH, maxT};

  const readout = $('ble-scrub-readout');
  if (readout) {
    const p = sIdx >= 0 ? pts[sIdx] : pts[hi];
    if (p) {
      readout.textContent = `${_bleFmtSec(p[0])} · ${(p[1] / 100).toFixed(1)}g · ${(Math.max(0, p[2]) / 100).toFixed(1)}g/s`;
    }
  }

  const trimBar = $('ble-trim-bar');
  if (trimBar) {
    trimBar.hidden = !showTrim;
    if (showTrim && $('ble-trim-info')) {
      const tSpan = Math.max(0, pts[hi][0] - pts[lo][0]);
      const wEnd = (pts[hi][1] / 100).toFixed(1);
      $('ble-trim-info').textContent = `裁剪区间 ${_bleFmtSec(pts[lo][0])} → ${_bleFmtSec(pts[hi][0])}（时长 ${_bleFmtSec(tSpan)} · ${wEnd}g）`;
    }
  }
}

function _nearestBleIdxByClientX(svg, clientX) {
  const b = svg._bounds;
  const pts = bleState.rawPoints;
  if (!b || pts.length < 2) return 0;
  const rect = svg.getBoundingClientRect();
  if (!rect.width) return 0;
  const vx = ((clientX - rect.left) / rect.width) * b.W;
  const t = Math.max(0, Math.min(b.maxT, ((vx - b.padL) / b.plotW) * b.maxT));
  let best = 0, bestD = Infinity;
  for (let i = 0; i < pts.length; i++) {
    const d = Math.abs(pts[i][0] - t);
    if (d < bestD) { bestD = d; best = i; }
  }
  return best;
}

function _initBleSvgEvents() {
  const svg = $('ble-live-svg');
  if (!svg || svg._bleBound) return;
  svg._bleBound = true;

  svg.addEventListener('pointerdown', ev => {
    const h = ev.target.closest?.('.ble-trim-handle');
    if (h && !bleState.recording && bleState.rawPoints.length >= 2) {
      ev.preventDefault();
      bleState.trimDrag = {side: h.dataset.trim, pointerId: ev.pointerId};
      svg.setPointerCapture?.(ev.pointerId);
      svg.classList.add('dragging');
      return;
    }
    if (bleState.rawPoints.length >= 2) {
      bleState.scrubIdx = _nearestBleIdxByClientX(svg, ev.clientX);
      _renderBleSparkline();
    }
  });

  svg.addEventListener('pointermove', ev => {
    if (bleState.trimDrag && bleState.trimDrag.pointerId === ev.pointerId) {
      const idx = _nearestBleIdxByClientX(svg, ev.clientX);
      const maxI = bleState.rawPoints.length - 1;
      if (bleState.trimDrag.side === 'start') {
        bleState.trimStartIdx = Math.max(0, Math.min((bleState.trimEndIdx > 0 ? bleState.trimEndIdx : maxI) - 1, idx));
      } else {
        bleState.trimEndIdx = Math.max((bleState.trimStartIdx || 0) + 1, Math.min(maxI, idx));
      }
      _syncBleTrimSlice();
      renderBleUI();
      return;
    }
    if (bleState.rawPoints.length >= 2) {
      bleState.scrubIdx = _nearestBleIdxByClientX(svg, ev.clientX);
      _renderBleSparkline();
    }
  });

  const endDrag = ev => {
    if (!bleState.trimDrag || (ev && bleState.trimDrag.pointerId !== ev.pointerId)) return;
    svg.releasePointerCapture?.(bleState.trimDrag.pointerId);
    bleState.trimDrag = null;
    svg.classList.remove('dragging');
  };
  svg.addEventListener('pointerup', endDrag);
  svg.addEventListener('pointercancel', endDrag);
  svg.addEventListener('pointerleave', () => {
    if (!bleState.trimDrag && bleState.scrubIdx >= 0) {
      bleState.scrubIdx = -1;
      _renderBleSparkline();
    }
  });
}

function updateBleDockBar() {
  const dock = $('ble-dock-bar');
  if (!dock) return;
  const modalOpen = $('timer-sheet-backdrop') && !$('timer-sheet-backdrop').hidden;
  const showDock = (bleState.connected || bleState.rawPoints.length > 1) && !modalOpen;
  dock.hidden = !showDock;
  if (!showDock) return;
  const name = $('ble-dock-name');
  const met = $('ble-dock-metrics');
  if (name) {
    const bat = bleState.batteryPct != null ? ` · ${bleState.batteryPct}%` : '';
    name.textContent = `${bleState.deviceName || 'BOOKOO 蓝牙秤'}${bat}`;
  }
  if (met) {
    const status = bleState.recording ? '录制中 · ' : (bleState.rawPoints.length > 1 ? '待保存 · ' : '');
    met.textContent = `${status}${(bleState.weightCg / 100).toFixed(1)}g · ${(Math.max(0, bleState.flowCgps) / 100).toFixed(1)}g/s · ${_bleFmtSec(bleState.timerMs)}`;
  }
  if ($('ble-dock-tare')) $('ble-dock-tare').hidden = !bleState.connected;
}

function renderBleUI() {
  const supported = isWebBluetoothSupported();
  if ($('ble-unsupported')) $('ble-unsupported').hidden = supported;
  if ($('ble-connect-wrap')) $('ble-connect-wrap').hidden = !supported;

  const badge = $('ble-status-badge');
  if (badge) {
    badge.className = 'ble-status-badge' + (bleState.connected ? ' online' : '');
    if (bleState.connecting) badge.textContent = '正在配对蓝牙秤...';
    else if (bleState.connected) {
      const bat = bleState.batteryPct != null ? ` · 电量 ${bleState.batteryPct}%` : '';
      badge.textContent = `${bleState.deviceName || 'BOOKOO 电子秤'} 已连接${bat}`;
    } else {
      badge.textContent = '未连接蓝牙秤';
    }
  }

  if ($('ble-connect-btn')) {
    $('ble-connect-btn').hidden = bleState.connected;
    $('ble-connect-btn').disabled = bleState.connecting;
    $('ble-connect-btn').textContent = bleState.connecting ? '扫描中...' : '连蓝牙秤';
  }
  if ($('ble-disconnect-btn')) $('ble-disconnect-btn').hidden = !bleState.connected;
  if ($('ble-tare-btn')) $('ble-tare-btn').hidden = !bleState.connected;

  if ($('ble-telemetry')) $('ble-telemetry').hidden = !bleState.connected && !bleState.rawPoints.length;
  if ($('ble-weight-val')) $('ble-weight-val').textContent = (bleState.weightCg / 100).toFixed(1);
  if ($('ble-flow-val')) $('ble-flow-val').textContent = (bleState.flowCgps / 100).toFixed(1);
  if ($('ble-timer-val')) $('ble-timer-val').textContent = duration(bleState.timerMs);
  if ($('ble-dose-pill')) {
    $('ble-dose-pill').hidden = bleState.detectedDoseG == null;
    if (bleState.detectedDoseG != null) $('ble-dose-pill').textContent = `已自动识粉 ${bleState.detectedDoseG}g`;
  }

  _syncBleTrimSlice();
  const pts = bleState.points;
  const hasSaveable = pts.length >= 2 && pts[pts.length - 1][0] >= 15000 && pts[pts.length - 1][1] >= 3000;
  if ($('ble-rec-btn')) {
    $('ble-rec-btn').hidden = !bleState.connected || bleState.recording;
    $('ble-rec-btn').textContent = bleState.rawPoints.length > 1 ? '重录' : '开始录制';
  }
  if ($('ble-stop-btn')) $('ble-stop-btn').hidden = !bleState.recording;
  if ($('ble-save-btn')) {
    $('ble-save-btn').hidden = !hasSaveable || bleState.recording;
    $('ble-save-btn').disabled = bleState.saving;
    const last = pts[pts.length - 1];
    if (last) $('ble-save-btn').textContent = bleState.saving ? '保存中...' : `保存 · ${(last[1] / 100).toFixed(0)}g`;
  }

  const conn = $('connection');
  const connTxt = $('connection-text');
  if (bleState.connected && conn && connTxt) {
    conn.hidden = false;
    conn.classList.add('online');
    connTxt.textContent = bleState.batteryPct != null ? `蓝牙秤 · ${bleState.batteryPct}%` : '蓝牙秤在线';
  }
  updateBleDockBar();
  _renderBleSparkline();
}

async function _writeBleCmd(bytes) {
  if (!bleState.cmdChar || !bytes) return false;
  try {
    if (bleState.cmdChar.writeValueWithoutResponse) {
      await bleState.cmdChar.writeValueWithoutResponse(bytes);
    } else {
      await bleState.cmdChar.writeValue(bytes);
    }
    return true;
  } catch {
    try {
      await bleState.cmdChar.writeValue(bytes);
      return true;
    } catch {
      return false;
    }
  }
}

function _detachBleListeners() {
  try {
    if (bleState.weightChar && bleState._onWeight) {
      bleState.weightChar.removeEventListener('characteristicvaluechanged', bleState._onWeight);
    }
  } catch {}
  try {
    if (bleState.cmdChar && bleState._onCmd) {
      bleState.cmdChar.removeEventListener('characteristicvaluechanged', bleState._onCmd);
    }
  } catch {}
  try {
    if (bleState.device && bleState._onDisc) {
      bleState.device.removeEventListener('gattserverdisconnected', bleState._onDisc);
    }
  } catch {}
  bleState._onWeight = null;
  bleState._onCmd = null;
  bleState._onDisc = null;
}

async function connectBleScale() {
  if (!isWebBluetoothSupported()) {
    toast('当前浏览器不支持网页蓝牙，请改用计时记杯');
    return;
  }
  if (bleState.connecting) return;
  bleState.connecting = true;
  renderBleUI();
  let pendingDev = null;
  let pendingWChar = null, pendingCChar = null, pendingOnW = null, pendingOnC = null, pendingOnDisc = null;
  try {
    const dev = await navigator.bluetooth.requestDevice({
      filters: [
        {namePrefix: 'BOOKOO'},
        {namePrefix: 'TIMEMORE'},
        {namePrefix: 'Timemore'},
        {namePrefix: 'Black Mirror'},
        {namePrefix: 'TES01'},
        {services: [BOOKOO_SVC_UUID]},
        {services: [TIMEMORE_OPEN_SVC_UUID]},
        {services: [TIMEMORE_CLASSIC_SVC_UUID]},
      ],
      optionalServices: [BOOKOO_SVC_UUID, TIMEMORE_OPEN_SVC_UUID, TIMEMORE_CLASSIC_SVC_UUID],
    });
    if (bleState.device && bleState.device !== dev) {
      _detachBleListeners();
      try { bleState.device.gatt?.disconnect(); } catch {}
    } else {
      _detachBleListeners();
    }
    pendingDev = dev;
    pendingOnDisc = () => {
      _detachBleListeners();
      bleState.connected = false;
      bleState.weightChar = null;
      bleState.cmdChar = null;
      if (bleState.recording) _finishBleRecording(false);
      else if (typeof _releaseTimerWakeLock === 'function') _releaseTimerWakeLock();
      renderBleUI();
      if (typeof applySpaceStatus === 'function' && lastStatus) applySpaceStatus(lastStatus);
      toast('蓝牙电子秤已断开');
    };
    dev.addEventListener('gattserverdisconnected', pendingOnDisc);
    const server = await dev.gatt.connect();

    let proto = 'bookoo', wChar = null, cChar = null;
    try {
      const svc = await server.getPrimaryService(BOOKOO_SVC_UUID);
      wChar = await svc.getCharacteristic(BOOKOO_WEIGHT_UUID);
      pendingWChar = wChar;
      pendingOnW = ev => _handleDecodedFrame(decodeBookooFrame(ev.target.value));
      wChar.addEventListener('characteristicvaluechanged', pendingOnW);
      await wChar.startNotifications();
      try {
        cChar = await svc.getCharacteristic(BOOKOO_CMD_UUID);
        pendingCChar = cChar;
        pendingOnC = ev => _handleDecodedFrame(decodeBookooFrame(ev.target.value));
        cChar.addEventListener('characteristicvaluechanged', pendingOnC);
        await cChar.startNotifications();
      } catch {}
    } catch {
      try {
        const svc = await server.getPrimaryService(TIMEMORE_OPEN_SVC_UUID);
        proto = 'timemore_open';
        wChar = await svc.getCharacteristic(TIMEMORE_OPEN_NOTIFY_UUID);
        pendingWChar = wChar;
        pendingOnW = ev => _handleDecodedFrame(decodeTimemoreOpenFrame(ev.target.value));
        wChar.addEventListener('characteristicvaluechanged', pendingOnW);
        await wChar.startNotifications();
        try { cChar = await svc.getCharacteristic(TIMEMORE_OPEN_WRITE_UUID); } catch {}
      } catch {
        const svc = await server.getPrimaryService(TIMEMORE_CLASSIC_SVC_UUID);
        proto = 'timemore_classic';
        wChar = await svc.getCharacteristic(TIMEMORE_CLASSIC_WEIGHT_UUID);
        pendingWChar = wChar;
        pendingOnW = ev => _handleDecodedFrame(decodeTimemoreClassicFrame(ev.target.value));
        wChar.addEventListener('characteristicvaluechanged', pendingOnW);
        await wChar.startNotifications();
        try { cChar = await svc.getCharacteristic(TIMEMORE_CLASSIC_CMD_UUID); } catch {}
      }
    }

    bleState.device = dev;
    bleState.server = server;
    bleState.protocol = proto;
    bleState.weightChar = wChar;
    bleState.cmdChar = cChar;
    bleState._onDisc = pendingOnDisc;
    bleState._onWeight = pendingOnW;
    bleState._onCmd = pendingOnC;
    bleState.deviceName = dev.name || (proto === 'bookoo' ? 'BOOKOO 电子秤' : '泰摩黑镜电子秤');
    bleState.connected = true;
    bleState.batteryPct = null;
    bleState.lastTimerMs = null;
    bleState.scaleTickBaseMs = null;
    bleState.scaleTickBaseAt = 0;
    bleState.lastWeightAt = 0;
    bleState.lastWeightCgForFlow = null;
    if (proto === 'timemore_open' && cChar) {
      _writeBleCmd(TIMEMORE_OPEN_BAT_READ_CMD).catch(() => {});
    }
    const tip = proto === 'timemore_classic'
      ? `已连上 ${bleState.deviceName}，点「开始录制」同步曲线`
      : `已连上 ${bleState.deviceName}，开秤计时自动记录`;
    toast(tip);
  } catch (err) {
    // Always release GATT and listeners on partial handshake failure so scale never locks up
    try { if (pendingWChar && pendingOnW) pendingWChar.removeEventListener('characteristicvaluechanged', pendingOnW); } catch {}
    try { if (pendingCChar && pendingOnC) pendingCChar.removeEventListener('characteristicvaluechanged', pendingOnC); } catch {}
    try { if (pendingDev && pendingOnDisc) pendingDev.removeEventListener('gattserverdisconnected', pendingOnDisc); } catch {}
    try { pendingDev?.gatt?.disconnect(); } catch {}
    if (err && err.name !== 'NotFoundError') toast(err.message || '蓝牙连接失败，请确认电子秤已开机');
  } finally {
    bleState.connecting = false;
    renderBleUI();
  }
}

function disconnectBleScale() {
  _detachBleListeners();
  try { bleState.device?.gatt?.disconnect(); } catch {}
  bleState.connected = false;
  bleState.weightChar = null;
  bleState.cmdChar = null;
  if (bleState.recording) _finishBleRecording(false);
  else if (typeof _releaseTimerWakeLock === 'function') _releaseTimerWakeLock();
  renderBleUI();
  if (typeof applySpaceStatus === 'function' && lastStatus) applySpaceStatus(lastStatus);
}

async function stopBleScaleTimer() {
  const cmd = bleState.protocol === 'timemore_open'
    ? TIMEMORE_OPEN_STOP_CMD
    : (bleState.protocol === 'timemore_classic' ? TIMEMORE_CLASSIC_STOP_CMD : BOOKOO_STOP_TIMER_CMD);
  return _writeBleCmd(cmd);
}

async function tareBleScale() {
  if (!bleState.cmdChar) { toast('当前秤暂不支持远程去皮，请按秤面去皮键'); return; }
  const cmd = bleState.protocol === 'timemore_open'
    ? TIMEMORE_OPEN_TARE_CMD
    : (bleState.protocol === 'timemore_classic' ? TIMEMORE_CLASSIC_TARE_CMD : BOOKOO_TARE_CMD);
  const ok = await _writeBleCmd(cmd);
  toast(ok ? '已发送去皮指令' : '远程去皮未响应，请按秤面去皮键');
}

async function saveBleBrew() {
  if (bleState.saving) return;
  _syncBleTrimSlice();
  const pts = bleState.points;
  if (pts.length < 2) { toast('还没有录到完整冲煮曲线'); return; }
  const last = pts[pts.length - 1];
  const durS = Math.round(last[0] / 100) / 10;
  const finalG = Math.round(last[1] / 10) / 10;
  if (durS < 15 || finalG < 30) {
    toast('冲煮时长需满 15 秒且水量至少 30g');
    return;
  }
  const beanId = $('tm-bean-select')?.value ? Number($('tm-bean-select').value) : null;
  const doseG = ($('tm-dose')?.value !== '' && $('tm-dose')?.value != null) ? Number($('tm-dose').value) : bleState.detectedDoseG;
  const tempC = ($('tm-temp')?.value !== '' && $('tm-temp')?.value != null) ? Number($('tm-temp').value) : null;
  const grindEval = ($('tm-grind')?.value || '').trim().slice(0, 40);
  if (typeof _validateBrewParams === 'function' && typeof _handleBrewParamInvalid === 'function') {
    if (_handleBrewParamInvalid(_validateBrewParams({durationS: durS, finalG, doseG, tempC}))) return;
  }
  const notes = ($('ble-notes')?.value || '').trim();
  bleState.saving = true;
  renderBleUI();
  try {
    const ok = await _submitManualBrew({
      source: 'web_ble',
      duration_s: durS,
      final_g: finalG,
      dose_g: doseG,
      temp_c: tempC,
      grind_eval: grindEval,
      bean_id: beanId,
      points: pts,
      notes,
    }, $('ble-save-btn'));
    if (ok) {
      _resetBleRecording();
      if ($('ble-notes')) $('ble-notes').value = '';
    }
  } finally {
    bleState.saving = false;
    renderBleUI();
  }
}

function initBleScaleUI() {
  $('ble-connect-btn')?.addEventListener('click', connectBleScale);
  $('ble-disconnect-btn')?.addEventListener('click', disconnectBleScale);
  $('ble-tare-btn')?.addEventListener('click', tareBleScale);
  $('ble-dock-tare')?.addEventListener('click', tareBleScale);
  $('ble-dock-open')?.addEventListener('click', () => openBrewTimerSheet('ble'));
  $('ble-rec-btn')?.addEventListener('click', () => _startBleRecording(true));
  $('ble-stop-btn')?.addEventListener('click', () => _finishBleRecording(false));
  $('ble-save-btn')?.addEventListener('click', saveBleBrew);
  $('ble-trim-auto-btn')?.addEventListener('click', () => {
    if (bleState.rawPoints.length < 2) return;
    bleState.trimStartIdx = 0;
    bleState.trimEndIdx = _computeAutoLiftoffEndIdx(bleState.rawPoints);
    renderBleUI();
  });
  $('ble-trim-reset-btn')?.addEventListener('click', () => {
    if (bleState.rawPoints.length < 2) return;
    bleState.trimStartIdx = 0;
    bleState.trimEndIdx = bleState.rawPoints.length - 1;
    renderBleUI();
  });
  $('desk-ble-btn')?.addEventListener('click', () => openBrewTimerSheet('ble'));
  $('sp-ble-open-btn')?.addEventListener('click', () => {
    if (typeof closeSpaceManageSheet === 'function') closeSpaceManageSheet();
    openBrewTimerSheet('ble');
  });
  _initBleSvgEvents();
  renderBleUI();
}

window.__sharedPourBle = {
  decodeBookooFrame,
  decodeTimemoreOpenFrame,
  decodeTimemoreClassicFrame,
  buildTimemoreOpenCmd,
  feedFrameForTest: raw => {
    bleState.connected = true;
    bleState.deviceName = 'BOOKOO_SC_U (测试)';
    _handleDecodedFrame(decodeBookooFrame(raw));
  },
  stopForTest: () => _finishBleRecording(false),
  getState: () => ({
    connected: bleState.connected,
    recording: bleState.recording,
    rawCount: bleState.rawPoints.length,
    pointsCount: bleState.points.length,
    trimStartIdx: bleState.trimStartIdx,
    trimEndIdx: bleState.trimEndIdx,
    detectedDoseG: bleState.detectedDoseG,
    weightCg: bleState.weightCg,
  }),
};

if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', initBleScaleUI, {once: true});
else queueMicrotask(initBleScaleUI);
