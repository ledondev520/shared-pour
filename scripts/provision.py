"""Send Wi-Fi configuration over USB without putting passwords in argv or logs."""
import argparse
import json
import time
import termios
from pathlib import Path


def encode_config(config):
    ssid, password = config.get("ssid"), config.get("password")
    if not isinstance(ssid, str) or not 1 <= len(ssid.encode()) <= 32 or "\0" in ssid:
        raise ValueError("SSID must be 1..32 UTF-8 bytes")
    if not isinstance(password, str) or "\0" in password or not (len(password.encode()) == 0 or 8 <= len(password.encode()) <= 63):
        raise ValueError("password must be empty or 8..63 UTF-8 bytes")
    return (json.dumps({"op": "configure", "ssid": ssid, "password": password}, ensure_ascii=False) + "\n").encode()


def main():
    import serial
    parser = argparse.ArgumentParser()
    parser.add_argument("--port", required=True)
    parser.add_argument("--config", type=Path, default=Path.home() / ".config/bookoo-collector/wifi.json")
    args = parser.parse_args()
    if args.config.stat().st_mode & 0o077:
        raise SystemExit("Wi-Fi configuration must have mode 0600")
    command = encode_config(json.loads(args.config.read_text()))
    with serial.Serial(port=None, baudrate=115200, timeout=1) as connection:
        connection.port = args.port
        connection.dtr = False
        connection.rts = False
        connection.open()
        settings = termios.tcgetattr(connection.fileno())
        settings[2] &= ~termios.HUPCL
        termios.tcsetattr(connection.fileno(), termios.TCSANOW, settings)
        time.sleep(2)
        connection.reset_input_buffer()
        connection.write(command)
        connection.flush()
        deadline = time.monotonic() + 20
        while time.monotonic() < deadline:
            line = connection.readline().strip()
            if line == b"CONFIG_SAVED":
                print("Wi-Fi configuration saved; device restarting.")
                return
            if line in (b"CONFIG_INVALID", b"CONFIG_SAVE_FAILED"):
                raise SystemExit(line.decode())
        raise SystemExit("No configuration acknowledgement; check USB port and firmware.")


if __name__ == "__main__":
    main()
