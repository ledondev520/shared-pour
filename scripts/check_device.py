"""Hardware regression: real BLE measurements must upload without panics/reboots."""
import argparse
import time
import termios
from pathlib import Path
import serial

parser = argparse.ArgumentParser()
parser.add_argument("--port", required=True)
parser.add_argument("--seconds", type=int, default=60)
parser.add_argument("--log", type=Path, required=True)
args = parser.parse_args()
saved = boots = 0
wifi = scale = False
with serial.Serial(port=None, baudrate=115200, timeout=1) as connection:
    connection.port = args.port
    connection.dtr = connection.rts = False
    connection.open()
    # CH340 control lines must stay released when the Mac closes the monitor.
    settings = termios.tcgetattr(connection.fileno())
    settings[2] &= ~termios.HUPCL
    termios.tcsetattr(connection.fileno(), termios.TCSANOW, settings)
    deadline = time.monotonic() + args.seconds
    with args.log.open("w") as log:
        while time.monotonic() < deadline:
            line = connection.readline().decode(errors="replace").strip()
            if not line:
                continue
            log.write(line + "\n"); log.flush()
            if "Guru Meditation" in line or "Stack canary" in line or "abort()" in line:
                raise SystemExit("FAIL: device panic during real upload; see log")
            if line.startswith("BOOKOO_READY"):
                boots += 1
                if boots > 1:
                    raise SystemExit("FAIL: unexpected device restart")
            wifi |= line.startswith("WIFI_CONNECTED")
            scale |= line.startswith("SCALE_CONNECTED")
            saved += line.startswith("SAVED ")
    if not (wifi and scale and saved >= 3):
        raise SystemExit(f"INCOMPLETE: wifi={wifi}, scale={scale}, saved_batches={saved}")
    print(f"PASS: {args.seconds}s real BLE/HTTPS run, {saved} saved batches, no panic/restart")
