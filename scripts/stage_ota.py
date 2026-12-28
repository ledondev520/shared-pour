#!/usr/bin/env python3
"""Stage a compiled ESP32 firmware binary + SHA-256 manifest for HTTPS OTA delivery."""
import argparse
import hashlib
import json
import shutil
import subprocess
from pathlib import Path


def build_manifest(bin_path: Path, version: str) -> dict:
    raw = bin_path.read_bytes()
    return {
        "version": version.strip(),
        "file": "firmware.bin",
        "size": len(raw),
        "sha256": hashlib.sha256(raw).hexdigest(),
    }


def main():
    parser = argparse.ArgumentParser(description="Stage ESP32 OTA firmware.bin + manifest.json")
    parser.add_argument("--bin", required=True, type=Path, help="Path to compiled firmware.bin")
    parser.add_argument("--version", required=True, help="Exact FIRMWARE_VERSION string in config.h")
    parser.add_argument("--out-dir", type=Path, help="Local staging directory")
    parser.add_argument("--ssh-host", help="Optional SSH host (e.g. sfo-vps) to deploy to /var/lib/bookoo-collector/ota/")
    args = parser.parse_args()

    if not args.bin.is_file():
        raise SystemExit(f"Firmware binary not found: {args.bin}")
    mf = build_manifest(args.bin, args.version)
    print(json.dumps(mf, indent=2, ensure_ascii=False))

    if args.out_dir:
        args.out_dir.mkdir(parents=True, exist_ok=True)
        shutil.copy2(args.bin, args.out_dir / "firmware.bin")
        (args.out_dir / "manifest.json").write_text(json.dumps(mf, indent=2) + "\n", encoding="utf-8")
        print(f"Staged locally in {args.out_dir}")

    if args.ssh_host:
        import tempfile
        with tempfile.TemporaryDirectory() as td:
            tdp = Path(td)
            shutil.copy2(args.bin, tdp / "firmware.bin")
            (tdp / "manifest.json").write_text(json.dumps(mf, indent=2) + "\n", encoding="utf-8")
            subprocess.run(["ssh", args.ssh_host, "mkdir -p /var/lib/bookoo-collector/ota"], check=True)
            subprocess.run([
                "scp", str(tdp / "firmware.bin"), str(tdp / "manifest.json"),
                f"{args.ssh_host}:/var/lib/bookoo-collector/ota/",
            ], check=True)
            print(f"Deployed OTA release {mf['version']} to {args.ssh_host}:/var/lib/bookoo-collector/ota/")


if __name__ == "__main__":
    main()
