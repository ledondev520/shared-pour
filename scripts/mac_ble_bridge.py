#!/usr/bin/env python3
"""Mac mini BLE bridge for BOOKOO Themis Ultra with reverse-BLE liftoff auto-stop.

Run signal check (zero global installs):
  uv run --with bleak python scripts/mac_ble_bridge.py --scan

Run live bridge (requires ~/.config/bookoo-collector/bridge.json mode 0600 or env vars):
  BOOKOO_INGEST_URL=https://.../v1/samples BOOKOO_TOKEN=... \
    uv run --with bleak python scripts/mac_ble_bridge.py
"""
import argparse
import asyncio
import json
import logging
import os
import secrets
import time
import urllib.error
import urllib.request
from collections import deque
from pathlib import Path

BOOKOO_SVC_UUID = "00000ffe-0000-1000-8000-00805f9b34fb"
BOOKOO_WEIGHT_UUID = "0000ff11-0000-1000-8000-00805f9b34fb"
BOOKOO_CMD_UUID = "0000ff12-0000-1000-8000-00805f9b34fb"
BOOKOO_STOP_TIMER_CMD = bytes([0x03, 0x0A, 0x05, 0x00, 0x00, 0x0C])


def valid_bookoo_frame(data: bytes) -> bool:
    if not data or len(data) != 20 or data[0] != 0x03:
        return False
    chk = 0
    for b in data:
        chk ^= b
    return chk == 0


class LiftoffAutoStop:
    """Python mirror of firmware AutoStopTracker (calibrated from real multi-stage brews)."""
    MIN_BREW_TIMER_MS = 20_000
    MIN_PEAK_CG = 6_000        # >= 60.0 g
    LIFT_DROP_CG = 6_500       # >= 65.0 g drop (dripper or whole server)
    LIFT_HOLD_MS = 1_200       # 1.2s continuous drop
    TIMER_ACTIVE_WINDOW_MS = 1_500
    STOP_RETRY_MS = 450
    MAX_STOP_ATTEMPTS = 2

    def __init__(self):
        self.reset()

    def reset_brew(self):
        self.last_advance_ms = 0
        self.peak_cg = 0
        self.drop_since_ms = 0
        self.stop_armed = False
        self.stop_done = False
        self.stop_attempts = 0
        self.last_stop_ms = 0

    def reset(self):
        self.has_prev = False
        self.prev_timer_ms = 0
        self.last_weight_cg = 0
        self.reset_brew()

    def on_frame(self, data: bytes, uptime_ms: int) -> None:
        if not valid_bookoo_frame(data):
            return
        if data[1] == 0x0D:
            if data[2] == 0:
                self.stop_armed = False
                self.stop_done = True
                self.drop_since_ms = 0
            elif data[2] == 1:
                self.reset_brew()
            return
        if data[1] != 0x0B or data[5] not in (1, 2) or data[6] not in (ord("+"), ord("-")):
            return
        timer_ms = int.from_bytes(data[2:5], "big")
        mag = int.from_bytes(data[7:10], "big")
        weight_cg = -mag if data[6] == ord("-") else mag

        if timer_ms == 0 or (self.has_prev and timer_ms < self.prev_timer_ms):
            self.reset_brew()
            self.has_prev = True
            self.prev_timer_ms = timer_ms
            self.last_weight_cg = weight_cg
            return

        advancing = self.has_prev and timer_ms > self.prev_timer_ms
        if advancing:
            self.last_advance_ms = uptime_ms
        self.has_prev = True
        self.prev_timer_ms = timer_ms
        self.last_weight_cg = weight_cg

        if self.stop_armed and not advancing and self.last_stop_ms > 0 and (uptime_ms - self.last_stop_ms) >= 250:
            self.stop_armed = False
            self.stop_done = True
            return

        if self.stop_done or self.stop_armed:
            return

        timer_active = self.last_advance_ms > 0 and (uptime_ms - self.last_advance_ms) <= self.TIMER_ACTIVE_WINDOW_MS
        if timer_ms >= self.MIN_BREW_TIMER_MS and timer_active:
            if weight_cg > self.peak_cg:
                self.peak_cg = weight_cg
                self.drop_since_ms = 0
            elif self.peak_cg >= self.MIN_PEAK_CG and weight_cg <= self.peak_cg - self.LIFT_DROP_CG:
                if self.drop_since_ms == 0:
                    self.drop_since_ms = uptime_ms
                elif (uptime_ms - self.drop_since_ms) >= self.LIFT_HOLD_MS:
                    self.stop_armed = True
                    self.stop_attempts = 0
                    self.last_stop_ms = 0
            else:
                self.drop_since_ms = 0
        else:
            self.drop_since_ms = 0

    def poll_stop_due(self, uptime_ms: int) -> bool:
        if not self.stop_armed:
            return False
        if self.stop_attempts >= self.MAX_STOP_ATTEMPTS:
            self.stop_armed = False
            self.stop_done = True
            return False
        if self.last_advance_ms == 0 or (uptime_ms - self.last_advance_ms) > self.TIMER_ACTIVE_WINDOW_MS:
            self.stop_armed = False
            self.stop_done = True
            return False
        if self.stop_attempts == 0 or (uptime_ms - self.last_stop_ms) >= self.STOP_RETRY_MS:
            self.stop_attempts += 1
            self.last_stop_ms = uptime_ms
            return True
        return False


def _rssi_grade(rssi) -> str:
    if rssi is None:
        return "未知"
    if rssi >= -65:
        return "极佳（完全可替代 ESP32）"
    if rssi >= -78:
        return "良好（可稳定替代 ESP32）"
    if rssi >= -86:
        return "偏弱（偶发掉包，建议用 ESP32）"
    return "太弱（建议继续用 ESP32）"


async def scan_once(timeout: float = 6.0):
    from bleak import BleakScanner
    devices = await BleakScanner.discover(timeout=timeout, return_adv=True)
    matches = []
    for addr, (dev, adv) in devices.items():
        name = (dev.name or adv.local_name or "").strip()
        uuids = [str(u).lower() for u in (adv.service_uuids or [])]
        if "bookoo" in name.lower() or any("0ffe" in u for u in uuids):
            matches.append((name or "BOOKOO", addr, adv.rssi))
    if matches:
        for name, addr, rssi in matches:
            print(f"[找到布谷秤] {name}  地址={addr}  RSSI={rssi} dBm  信号评价={_rssi_grade(rssi)}")
    else:
        print(f"未搜到 BOOKOO 电子秤（共扫描到 {len(devices)} 台其他蓝牙设备）。")
        print("请确认：1) 布谷秤已开机亮屏；2) 吧台 ESP32 已暂时断电（避免占住唯一蓝牙连接）；3) 系统设置→隐私与安全性→蓝牙 已允许终端。")


def _load_bridge_config(path: Path) -> tuple[str, str, str]:
    url = os.environ.get("BOOKOO_INGEST_URL", "").strip()
    tok = os.environ.get("BOOKOO_TOKEN", "").strip()
    dev_id = os.environ.get("BOOKOO_DEVICE_ID", "bookoo-s3-01").strip()
    if (not url or not tok) and path.is_file():
        if path.stat().st_mode & 0o077:
            raise SystemExit(f"Refusing insecure config permissions on {path}; run chmod 600 {path}")
        cfg = json.loads(path.read_text("utf-8"))
        url = url or str(cfg.get("ingest_url") or "").strip()
        tok = tok or str(cfg.get("token") or "").strip()
        dev_id = str(cfg.get("device_id") or dev_id).strip()
    if not url.startswith("https://") or len(tok) < 32:
        raise SystemExit("请设置 BOOKOO_INGEST_URL / BOOKOO_TOKEN 或配置 ~/.config/bookoo-collector/bridge.json (chmod 600)")
    return url, tok, dev_id


def _post_batch(url: str, token: str, payload: dict) -> bool:
    req = urllib.request.Request(
        url,
        data=json.dumps(payload).encode("utf-8"),
        headers={"Content-Type": "application/json", "Authorization": f"Bearer {token}"},
        method="POST",
    )
    try:
        with urllib.request.urlopen(req, timeout=6) as resp:
            if resp.status != 200:
                return False
            ack = json.loads(resp.read().decode("utf-8"))
            return ack.get("boot_id") == payload["boot_id"] and ack.get("accepted") == len(payload["samples"])
    except Exception as exc:
        logging.warning("Upload retry: %s", exc)
        return False


async def run_bridge(ingest_url: str, token: str, device_id: str, auto_stop_enabled: bool = True):
    from bleak import BleakClient, BleakScanner

    boot_id = secrets.token_hex(16)
    t0 = time.monotonic()
    queue: deque[dict] = deque(maxlen=8192)
    seq = 0
    dropped = 0
    scale_addr = ""
    tracker = LiftoffAutoStop()

    def uptime_ms() -> int:
        return int((time.monotonic() - t0) * 1000)

    async def uploader():
        retry_s = 1.0
        while True:
            if queue:
                batch = [queue[i] for i in range(min(50, len(queue)))]
                body = {
                    "device_id": device_id,
                    "boot_id": boot_id,
                    "scale_address": scale_addr or "mac-ble",
                    "dropped": dropped,
                    "samples": batch,
                }
                ok = await asyncio.to_thread(_post_batch, ingest_url, token, body)
                if ok:
                    for _ in range(len(batch)):
                        queue.popleft()
                    retry_s = 0.05 if queue else 1.0
                else:
                    retry_s = min(retry_s * 2, 30.0)
            await asyncio.sleep(retry_s)

    up_task = asyncio.create_task(uploader())
    try:
        while True:
            logging.info("Scanning for BOOKOO scale...")
            devices = await BleakScanner.discover(timeout=5.0, return_adv=True)
            target = None
            for _, (dev, adv) in devices.items():
                name = (dev.name or adv.local_name or "").replace(" ", "_")
                if name.startswith("BOOKOO_SC_U") or "bookoo" in name.lower():
                    target = (dev, adv.rssi)
                    break
            if not target:
                await asyncio.sleep(3.0)
                continue
            dev, rssi = target
            scale_addr = str(dev.address)
            logging.info("Connecting to %s (%s, RSSI=%s)...", dev.name, scale_addr, rssi)
            tracker.reset()
            try:
                async with BleakClient(dev, timeout=12.0) as client:
                    logging.info("Connected to %s", dev.name)

                    def on_notify(char_label: str):
                        def _cb(_sender, data: bytearray):
                            nonlocal seq, dropped
                            raw = bytes(data)
                            if not valid_bookoo_frame(raw):
                                return
                            up = uptime_ms()
                            if auto_stop_enabled:
                                tracker.on_frame(raw, up)
                            if len(queue) == queue.maxlen:
                                dropped += 1
                            queue.append({
                                "seq": seq,
                                "uptime_ms": up,
                                "unix_ms": int(time.time() * 1000),
                                "characteristic": char_label,
                                "raw": raw.hex(),
                            })
                            seq += 1
                        return _cb

                    await client.start_notify(BOOKOO_WEIGHT_UUID, on_notify("ff11"))
                    try:
                        await client.start_notify(BOOKOO_CMD_UUID, on_notify("ff12"))
                    except Exception:
                        pass

                    while client.is_connected:
                        if auto_stop_enabled and tracker.poll_stop_due(uptime_ms()):
                            try:
                                await client.write_gatt_char(BOOKOO_CMD_UUID, BOOKOO_STOP_TIMER_CMD, response=False)
                                logging.info("AUTO_STOP_SENT attempt=%d timer_ms=%d peak_cg=%d weight_cg=%d",
                                             tracker.stop_attempts, tracker.prev_timer_ms, tracker.peak_cg, tracker.last_weight_cg)
                            except Exception as we:
                                logging.warning("Auto-stop BLE write failed: %s", we)
                        await asyncio.sleep(0.05)
            except Exception as exc:
                logging.warning("BLE session ended: %s", exc)
            await asyncio.sleep(2.0)
    finally:
        up_task.cancel()


def main():
    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(message)s")
    parser = argparse.ArgumentParser(description="Mac mini BLE bridge for BOOKOO Themis Ultra")
    parser.add_argument("--scan", action="store_true", help="Scan for BOOKOO scale and report RSSI signal strength")
    parser.add_argument("--config", type=Path, default=Path.home() / ".config/bookoo-collector/bridge.json")
    parser.add_argument("--no-auto-stop", action="store_true", help="Disable reverse-BLE liftoff auto-stop")
    args = parser.parse_args()

    if args.scan:
        asyncio.run(scan_once())
        return
    url, tok, dev_id = _load_bridge_config(args.config)
    asyncio.run(run_bridge(url, tok, dev_id, auto_stop_enabled=not args.no_auto_stop))


if __name__ == "__main__":
    main()
