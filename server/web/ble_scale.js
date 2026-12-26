'use strict';

const BOOKOO_SVC_UUID = 0x0FFE;
const BOOKOO_WEIGHT_UUID = 0xFF11;
const BOOKOO_CMD_UUID = 0xFF12;
const BOOKOO_TARE_CMD = new Uint8Array([0x03, 0x0A, 0x01, 0x00, 0x00, 0x08]);

const bleState = {
  device: null,
  server: null,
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
  lastRxAt: 0,
  recording: false,
  manualRecStartAt: 0,
  points: [],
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

function _trimBleLiftoff(pts) {
  if (pts.length < 3) return pts;
  const post = pts.filter(p => p[0] >= 5000);
  if (!post.length) return pts;
  const peak = Math.max(...post.map(p => p[1]));
  if (peak < 3000) return pts;
  const thresh = peak - 5000;
  if (pts[pts.length - 1][1] > thresh) return pts;
  let cut = pts.length - 1;
  while (cut > 0 && (pts[cut][0] < 5000 || pts[cut][1] < thresh)) cut--;
  return pts.slice(0, cut + 1);
}

function _handleDecodedFrame(frame) {
  if (!frame) return;
  const now = Date.now();
  bleState.lastRxAt = now;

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
  bleState.batteryPct = frame.battery_pct;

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
    const recT = bleState.manualRecStartAt ? Math.max(0, now - bleState.manualRecStartAt) : t;
    bleState.timerMs = recT;
    const lastPt = bleState.points[bleState.points.length - 1];
    if (!lastPt || recT > lastPt[0] || (recT === lastPt[0] && frame.weight_cg !== lastPt[1])) {
      bleState.points.push([recT, frame.weight_cg, frame.flow_cgps]);
      if (bleState.points.length > 3600) bleState.points.shift();
    }
    if (recT >= 5000) {
      if (frame.weight_cg > bleState.peakWeightCg) {
        bleState.peakWeightCg = frame.weight_cg;
        bleState.dropSinceAt = 0;
      } else if (bleState.peakWeightCg >= 3000 && frame.weight_cg <= bleState.peakWeightCg - 5000) {
        if (!bleState.dropSinceAt) bleState.dropSinceAt = now;
        else if (now - bleState.dropSinceAt >= 2500) {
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
  bleState.points = [[0, Math.max(0, bleState.weightCg), 0]];
  bleState.peakWeightCg = Math.max(0, bleState.weightCg);
  bleState.dropSinceAt = 0;
  renderBleUI();
}

function _finishBleRecording(autoLiftoff) {
  if (!bleState.recording) return;
  bleState.recording = false;
  bleState.manualRecStartAt = 0;
  bleState.settled = true;
  bleState.points = _trimBleLiftoff(bleState.points);
  renderBleUI();
  const last = bleState.points[bleState.points.length - 1];
  if (autoLiftoff && last && last[0] >= 15000 && last[1] >= 3000) {
    toast('检测到移杯收尾，已锁定本杯曲线，点「保存这杯」入库');
  }
}

function _resetBleRecording() {
  bleState.recording = false;
  bleState.manualRecStartAt = 0;
  bleState.settled = false;
  bleState.points = [];
  bleState.peakWeightCg = 0;
  bleState.dropSinceAt = 0;
  bleState.timerMs = 0;
  renderBleUI();
}

function _renderBleSparkline() {
  const svg = $('ble-live-svg');
  if (!svg) return;
  const pts = bleState.points;
  const w = 320, h = 92, px = 8, py = 10;
  if (pts.length < 2) {
    svg.innerHTML =
      `<line x1="${px}" y1="${h - py}" x2="${w - px}" y2="${h - py}" stroke="#d8dad0" stroke-dasharray="3 4"/>`
      + `<text x="${w / 2}" y="${h / 2 + 4}" text-anchor="middle" fill="#8b8e83" font-size="11">开秤计时或点下方「开始录制」后实时出曲线</text>`;
    return;
  }
  const maxT = Math.max(15000, pts[pts.length - 1][0]);
  const maxW = Math.max(5000, ...pts.map(p => p[1])) * 1.1;
  const sx = t => px + ((w - px * 2) * t) / maxT;
  const sy = wg => h - py - ((h - py * 2) * Math.max(0, wg)) / maxW;
  let d = '';
  const step = Math.max(1, Math.ceil(pts.length / 160));
  for (let i = 0; i < pts.length; i += step) {
    const p = pts[i];
    d += (i === 0 ? 'M' : 'L') + sx(p[0]).toFixed(1) + ' ' + sy(p[1]).toFixed(1) + ' ';
  }
  const last = pts[pts.length - 1];
  const lx = sx(last[0]).toFixed(1), ly = sy(last[1]).toFixed(1);
  d += `L${lx} ${ly}`;
  const area = `${d} L${lx} ${(h - py).toFixed(1)} L${sx(pts[0][0]).toFixed(1)} ${(h - py).toFixed(1)} Z`;
  svg.innerHTML =
    `<defs><linearGradient id="ble-area-g" x1="0" y1="0" x2="0" y2="1"><stop offset="0%" stop-color="#385b43" stop-opacity="0.24"/><stop offset="100%" stop-color="#385b43" stop-opacity="0.02"/></linearGradient></defs>`
    + `<path d="${area}" fill="url(#ble-area-g)"/>`
    + `<path d="${d}" fill="none" stroke="#385b43" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"/>`
    + `<circle cx="${lx}" cy="${ly}" r="3.6" fill="#385b43" stroke="#fffef9" stroke-width="1.5"/>`;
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
    $('ble-connect-btn').textContent = bleState.connecting ? '扫描中...' : '配对 BOOKOO 蓝牙秤';
  }
  if ($('ble-disconnect-btn')) $('ble-disconnect-btn').hidden = !bleState.connected;
  if ($('ble-tare-btn')) $('ble-tare-btn').hidden = !bleState.connected;

  if ($('ble-telemetry')) $('ble-telemetry').hidden = !bleState.connected && !bleState.points.length;
  if ($('ble-weight-val')) $('ble-weight-val').textContent = (bleState.weightCg / 100).toFixed(1);
  if ($('ble-flow-val')) $('ble-flow-val').textContent = (bleState.flowCgps / 100).toFixed(1);
  if ($('ble-timer-val')) $('ble-timer-val').textContent = duration(bleState.timerMs);
  if ($('ble-dose-pill')) {
    $('ble-dose-pill').hidden = bleState.detectedDoseG == null;
    if (bleState.detectedDoseG != null) $('ble-dose-pill').textContent = `已自动识粉 ${bleState.detectedDoseG}g`;
  }

  const hasSaveable = bleState.points.length >= 2 && bleState.points[bleState.points.length - 1][0] >= 15000 && bleState.points[bleState.points.length - 1][1] >= 3000;
  if ($('ble-rec-btn')) {
    $('ble-rec-btn').hidden = !bleState.connected || bleState.recording;
    $('ble-rec-btn').textContent = bleState.points.length > 1 ? '重新录制' : '手动开始录制';
  }
  if ($('ble-stop-btn')) $('ble-stop-btn').hidden = !bleState.recording;
  if ($('ble-save-btn')) {
    $('ble-save-btn').hidden = !hasSaveable || bleState.recording;
    $('ble-save-btn').disabled = bleState.saving;
    const last = bleState.points[bleState.points.length - 1];
    if (last) $('ble-save-btn').textContent = bleState.saving ? '正在保存...' : `保存这杯 (${(last[1] / 100).toFixed(1)}g · ${duration(last[0])})`;
  }

  // Mirror BLE connection into header connection pill (especially helpful on personal spaces!)
  const conn = $('connection');
  const connTxt = $('connection-text');
  if (bleState.connected && conn && connTxt) {
    conn.hidden = false;
    conn.classList.add('online');
    connTxt.textContent = bleState.batteryPct != null ? `蓝牙秤 · ${bleState.batteryPct}%` : '蓝牙秤在线';
  }
  _renderBleSparkline();
}

async function connectBleScale() {
  if (!isWebBluetoothSupported()) {
    toast('当前浏览器不支持网页直连蓝牙，请使用电脑/安卓 Chrome 或 Edge');
    return;
  }
  if (bleState.connecting) return;
  bleState.connecting = true;
  renderBleUI();
  try {
    const dev = await navigator.bluetooth.requestDevice({
      filters: [{namePrefix: 'BOOKOO'}, {services: [BOOKOO_SVC_UUID]}],
      optionalServices: [BOOKOO_SVC_UUID],
    });
    dev.addEventListener('gattserverdisconnected', () => {
      bleState.connected = false;
      bleState.weightChar = null;
      bleState.cmdChar = null;
      if (bleState.recording) _finishBleRecording(false);
      renderBleUI();
      if (typeof applySpaceStatus === 'function' && lastStatus) applySpaceStatus(lastStatus);
      toast('蓝牙电子秤已断开');
    });
    const server = await dev.gatt.connect();
    const svc = await server.getPrimaryService(BOOKOO_SVC_UUID);
    const wChar = await svc.getCharacteristic(BOOKOO_WEIGHT_UUID);
    wChar.addEventListener('characteristicvaluechanged', ev => _handleDecodedFrame(decodeBookooFrame(ev.target.value)));
    await wChar.startNotifications();
    let cChar = null;
    try {
      cChar = await svc.getCharacteristic(BOOKOO_CMD_UUID);
      cChar.addEventListener('characteristicvaluechanged', ev => _handleDecodedFrame(decodeBookooFrame(ev.target.value)));
      await cChar.startNotifications();
    } catch {}
    bleState.device = dev;
    bleState.server = server;
    bleState.weightChar = wChar;
    bleState.cmdChar = cChar;
    bleState.deviceName = dev.name || 'BOOKOO 电子秤';
    bleState.connected = true;
    bleState.lastTimerMs = null;
    toast(`已连上 ${bleState.deviceName}，开秤计时即可自动记录`);
  } catch (err) {
    if (err && err.name !== 'NotFoundError') toast(err.message || '蓝牙连接失败，请确认电子秤已开机');
  } finally {
    bleState.connecting = false;
    renderBleUI();
  }
}

function disconnectBleScale() {
  try { bleState.device?.gatt?.disconnect(); } catch {}
  bleState.connected = false;
  bleState.weightChar = null;
  bleState.cmdChar = null;
  renderBleUI();
  if (typeof applySpaceStatus === 'function' && lastStatus) applySpaceStatus(lastStatus);
}

async function tareBleScale() {
  if (!bleState.cmdChar) { toast('当前秤暂不支持远程去皮，请按秤面去皮键'); return; }
  try {
    await bleState.cmdChar.writeValue(BOOKOO_TARE_CMD);
    toast('已发送去皮指令');
  } catch {
    toast('远程去皮未响应，请按秤面去皮键');
  }
}

async function saveBleBrew() {
  if (bleState.saving) return;
  const pts = _trimBleLiftoff(bleState.points);
  if (pts.length < 2) { toast('还没有录到完整冲煮曲线'); return; }
  const last = pts[pts.length - 1];
  const durS = Math.round(last[0] / 100) / 10;
  const finalG = Math.round(last[1] / 10) / 10;
  if (durS < 15 || finalG < 30) {
    toast('冲煮时长需满 15 秒且水量至少 30g');
    return;
  }
  const beanId = $('tm-bean-select')?.value ? Number($('tm-bean-select').value) : null;
  const doseG = $('tm-dose')?.value ? Number($('tm-dose').value) : bleState.detectedDoseG;
  const tempC = $('tm-temp')?.value ? Number($('tm-temp').value) : null;
  const notes = ($('ble-notes')?.value || '').trim();
  bleState.saving = true;
  renderBleUI();
  try {
    await _submitManualBrew({
      source: 'web_ble',
      duration_s: durS,
      final_g: finalG,
      dose_g: doseG,
      temp_c: tempC,
      bean_id: beanId,
      points: pts,
      notes,
    }, $('ble-save-btn'));
    _resetBleRecording();
    if ($('ble-notes')) $('ble-notes').value = '';
  } finally {
    bleState.saving = false;
    renderBleUI();
  }
}

function initBleScaleUI() {
  $('ble-connect-btn')?.addEventListener('click', connectBleScale);
  $('ble-disconnect-btn')?.addEventListener('click', disconnectBleScale);
  $('ble-tare-btn')?.addEventListener('click', tareBleScale);
  $('ble-rec-btn')?.addEventListener('click', () => _startBleRecording(true));
  $('ble-stop-btn')?.addEventListener('click', () => _finishBleRecording(false));
  $('ble-save-btn')?.addEventListener('click', saveBleBrew);
  $('desk-ble-btn')?.addEventListener('click', () => openBrewTimerSheet('ble'));
  $('sp-ble-open-btn')?.addEventListener('click', () => {
    if (typeof closeSpaceManageSheet === 'function') closeSpaceManageSheet();
    openBrewTimerSheet('ble');
  });
  renderBleUI();
}

window.__sharedPourBle = {
  decodeBookooFrame,
  feedFrameForTest: raw => {
    bleState.connected = true;
    bleState.deviceName = 'BOOKOO_SC_U (测试)';
    _handleDecodedFrame(decodeBookooFrame(raw));
  },
  getState: () => ({
    connected: bleState.connected,
    recording: bleState.recording,
    pointsCount: bleState.points.length,
    detectedDoseG: bleState.detectedDoseG,
    weightCg: bleState.weightCg,
  }),
};

if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', initBleScaleUI, {once: true});
else queueMicrotask(initBleScaleUI);
