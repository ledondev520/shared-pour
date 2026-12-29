#!/usr/bin/env python3
"""Read-only production telemetry & error audit helper for Shared Pour -> Stitch Loop context."""
import argparse
import json
import sqlite3
import subprocess
import sys
import time
from pathlib import Path


def collect_db_audit(db_path: str, days: int = 7) -> dict:
    conn = sqlite3.connect(f"file:{db_path}?mode=ro", uri=True)
    conn.row_factory = sqlite3.Row
    cur = conn.cursor()
    cutoff_ms = int((time.time() - days * 86400) * 1000)

    spaces = []
    for s in cur.execute("SELECT id, slug, title, created_ms, daily_ai_limit FROM spaces ORDER BY id").fetchall():
        sid = int(s["id"])
        brews = cur.execute("SELECT count(*) FROM brews WHERE space_id=?", (sid,)).fetchone()[0]
        beans = cur.execute("SELECT count(*) FROM beans WHERE space_id=?", (sid,)).fetchone()[0]
        lattes = cur.execute("SELECT count(*) FROM latte_arts WHERE space_id=?", (sid,)).fetchone()[0]
        comments = cur.execute(
            "SELECT count(*) FROM brew_comments WHERE brew_id IN (SELECT id FROM brews WHERE space_id=?)",
            (sid,),
        ).fetchone()[0]
        spaces.append({
            "space_id": sid,
            "is_main": sid == 0,
            "slug_len": len(s["slug"]),
            "created_ms": int(s["created_ms"]),
            "counts": {"brews": brews, "beans": beans, "lattes": lattes, "comments": comments},
        })

    ai_by_day = [
        dict(r)
        for r in cur.execute(
            "SELECT day_cn, status, count(*) AS calls, round(sum(cost_usd), 4) AS cost_usd "
            "FROM ai_usage_log WHERE ts_ms >= ? GROUP BY day_cn, status ORDER BY day_cn DESC",
            (cutoff_ms,),
        )
    ]
    ai_errors = [
        dict(r)
        for r in cur.execute(
            "SELECT day_cn, provider, model, feature, ref_type, ref_id, error "
            "FROM ai_usage_log WHERE status != 'ok' AND ts_ms >= ? ORDER BY id DESC LIMIT 30",
            (cutoff_ms,),
        )
    ]

    tables = {r[0] for r in cur.execute("SELECT name FROM sqlite_master WHERE type='table'").fetchall()}
    client_errors = []
    if "client_errors" in tables:
        client_errors = [
            dict(r)
            for r in cur.execute(
                "SELECT ts_ms, space_id, kind, ua_short, path, message, source "
                "FROM client_errors WHERE ts_ms >= ? ORDER BY id DESC LIMIT 50",
                (cutoff_ms,),
            ).fetchall()
        ]

    ux_funnel = []
    personal_bar_sessions = []
    if "ux_events" in tables:
        ux_funnel = [
            dict(r)
            for r in cur.execute(
                "SELECT (space_id = 0) AS is_main, event, detail, "
                "count(*) AS hits, count(DISTINCT client_hash) AS unique_sessions "
                "FROM ux_events WHERE ts_ms >= ? "
                "GROUP BY (space_id = 0), event, detail "
                "ORDER BY hits DESC LIMIT 60",
                (cutoff_ms,),
            ).fetchall()
        ]
        rows = cur.execute(
            "SELECT space_id, client_hash, ua_short, event, detail, ts_ms "
            "FROM ux_events WHERE space_id > 0 AND ts_ms >= ? ORDER BY ts_ms DESC LIMIT 200",
            (cutoff_ms,),
        ).fetchall()
        rows.reverse()
        by_sess = {}
        for r in rows:
            key = f"s{r['space_id']}:{r['client_hash']}"
            entry = by_sess.setdefault(key, {"space_id": r["space_id"], "ua": r["ua_short"], "steps": []})
            step = f"{r['event']}({r['detail']})" if r["detail"] else r["event"]
            if len(entry["steps"]) < 20:
                entry["steps"].append(step)
        personal_bar_sessions = list(by_sess.values())[:25]

    watermarks = {
        "max_ux_id": (cur.execute("SELECT coalesce(max(id), 0) FROM ux_events").fetchone()[0] if "ux_events" in tables else 0),
        "max_err_id": (cur.execute("SELECT coalesce(max(id), 0) FROM client_errors").fetchone()[0] if "client_errors" in tables else 0),
        "max_ai_err_id": cur.execute("SELECT coalesce(max(id), 0) FROM ai_usage_log WHERE status != 'ok'").fetchone()[0],
    }

    conn.close()
    return {
        "generated_at_ms": int(time.time() * 1000),
        "window_days": days,
        "watermarks": watermarks,
        "spaces_funnel": spaces,
        "ai_usage_by_day": ai_by_day,
        "ai_errors": ai_errors,
        "client_errors": client_errors,
        "ux_funnel": ux_funnel,
        "personal_bar_sessions": personal_bar_sessions,
    }


def collect_journal_errors(hours: int = 72) -> list[str]:
    try:
        out = subprocess.check_output(
            ["journalctl", "-u", "bookoo-collector", "--since", f"{hours} hours ago", "--no-pager"],
            text=True,
            stderr=subprocess.DEVNULL,
        )
    except Exception:
        return []
    keep = []
    for line in out.splitlines():
        if any(tok in line for tok in ("ERROR", "WARNING", "Traceback", "CLIENT_ERR", "SPACE_CREATE_400", " 500 ", " 503 ", " 400 ")):
            if any(bot in line for bot in ("/.env", "wp-config", "phpinfo", ".git", "actuator", ".aws")):
                continue
            keep.append(line[-240:])
    return keep[-60:]


def main() -> int:
    ap = argparse.ArgumentParser(description="Anonymized production health & error audit for Shared Pour")
    ap.add_argument("--db", default="/var/lib/bookoo-collector/readings.sqlite3")
    ap.add_argument("--days", type=int, default=7)
    ap.add_argument("--journal-hours", type=int, default=72)
    args = ap.parse_args()
    if not Path(args.db).exists():
        print(json.dumps({"error": f"db not found: {args.db}"}), file=sys.stderr)
        return 1
    report = collect_db_audit(args.db, days=args.days)
    report["journal_highlights"] = collect_journal_errors(hours=args.journal_hours)
    print(json.dumps(report, ensure_ascii=False, indent=2))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
