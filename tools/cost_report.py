#!/usr/bin/env python3
"""Fenbei (分杯) AI API cost & usage reconciliation CLI."""
import argparse
import csv
import json
import os
import subprocess
import sys
from pathlib import Path

DEFAULT_SSH_HOST = os.environ.get("BOOKOO_SSH_HOST", "root@your-collector-host")
DEFAULT_SSH_KEY = str(Path.home() / ".ssh" / "id_ed25519")
DEFAULT_RMB_RATE = 7.20

REMOTE_PY = """
import json, sqlite3, sys
sys.path.insert(0, '/opt/bookoo-collector')
from server import usage_ledger
db = sqlite3.connect('/var/lib/bookoo-collector/readings.sqlite3')
db.row_factory = sqlite3.Row
print(json.dumps(usage_ledger.usage_summary(db, limit=200), ensure_ascii=False))
"""


def load_summary(local_db: str | None, host: str, key: str) -> dict:
    if local_db:
        import sqlite3
        sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
        from server import usage_ledger
        db = sqlite3.connect(local_db)
        db.row_factory = sqlite3.Row
        try:
            return usage_ledger.usage_summary(db, limit=200)
        finally:
            db.close()
    cmd = ["ssh", "-o", "BatchMode=yes", "-i", key, host, "python3 -"]
    proc = subprocess.run(cmd, input=REMOTE_PY, text=True, capture_output=True, check=True)
    return json.loads(proc.stdout)


def fmt_money(usd: float, rate: float) -> str:
    return f"${usd:.4f} (约 ¥{usd * rate:.2f})"


def main() -> None:
    p = argparse.ArgumentParser(description="分杯项目 AI API 用量与费用核账工具")
    p.add_argument("--db", help="本地 SQLite 路径（省略则通过 SSH 读取 B 机实时账本）")
    p.add_argument("--host", default=DEFAULT_SSH_HOST)
    p.add_argument("--key", default=DEFAULT_SSH_KEY)
    p.add_argument("--rate", type=float, default=DEFAULT_RMB_RATE, help="USD->CNY 汇率，默认 7.20")
    p.add_argument("--csv", help="导出逐笔明细到指定 CSV 文件")
    p.add_argument("--limit", type=int, default=15, help="终端显示的最近明细条数")
    args = p.parse_args()

    s = load_summary(args.db, args.host, args.key)
    print(f"=== 分杯（SHARED POUR）AI API 费用核账 [{s['today_cn']}] ===")
    print(f"今日 ({s['today_cn']}): {s['today']['calls']} 次调用 | {fmt_money(s['today']['cost_usd'], args.rate)}")
    print(f"本月 ({s['month_cn']}):    {s['month']['calls']} 次调用 | {fmt_money(s['month']['cost_usd'], args.rate)}")
    print(f"累计总计:            {s['total']['calls']} 次调用 | {fmt_money(s['total']['cost_usd'], args.rate)}")
    print()

    print("--- 按功能拆解 ---")
    for row in s["by_feature"]:
        print(f"  {row['feature']:16s} {row['calls']:4d} 次 | in={row['in_tokens']:7d} out={row['out_tokens']:7d} | {fmt_money(row['cost_usd'], args.rate)}")
    print()

    print("--- 按模型拆解 ---")
    for row in s["by_model"]:
        print(f"  {row['model']:24s} {row['calls']:4d} 次 | in={row['in_tokens']:7d} out={row['out_tokens']:7d} | {fmt_money(row['cost_usd'], args.rate)}")
    print()

    print(f"--- 最近 {min(args.limit, len(s['recent']))} 条流水 ---")
    for r in s["recent"][: args.limit]:
        tag = "[回填]" if r.get("is_backfill") else ""
        ref = f"{r['ref_type']}#{r['ref_id']}" if r.get("ref_type") else "-"
        print(f"  #{r['id']:4d} {r['day_cn']} {r['feature']:14s} {r['model']:22s} {ref:10s} {r['status']:5s} ${r['cost_usd']:.5f} {tag}")
    print()
    print(f"备注: {s['note']}")

    if args.csv:
        out_path = Path(args.csv).expanduser()
        fields = [
            "id", "day_cn", "ts_ms", "provider", "model", "effort", "feature",
            "ref_type", "ref_id", "input_tokens", "cached_input_tokens", "output_tokens",
            "image_input_tokens", "image_output_tokens", "cost_usd", "latency_ms",
            "status", "error", "is_backfill",
        ]
        with out_path.open("w", newline="", encoding="utf-8-sig") as fh:
            w = csv.DictWriter(fh, fieldnames=fields)
            w.writeheader()
            for r in s["recent"]:
                w.writerow({k: r.get(k, "") for k in fields})
        print(f"已导出 {len(s['recent'])} 条流水至 {out_path}")


if __name__ == "__main__":
    main()
