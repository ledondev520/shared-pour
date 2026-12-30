#!/usr/bin/env python3
"""Automated daily flywheel: pull anonymized production telemetry/errors from sfo-vps
and feed fresh context (and optional clean code archive) into the Stitch Loop workspace."""
import argparse
import hashlib
import json
import os
import subprocess
import sys
import tempfile
import time
from datetime import datetime, timezone, timedelta
from pathlib import Path

DEFAULT_WORKSPACE = "d7ddff00-ef0a-4991-829a-dda1a8ae8621"
DEFAULT_SSH_HOST = "sfo-vps"
DEFAULT_REMOTE_AUDIT = "/opt/bookoo-collector/scripts/prod_audit.py"
STATE_DIR = Path.home() / ".local" / "state" / "shared-pour"
STATE_FILE = STATE_DIR / "stitch_sync_state.json"
LOG_FILE = STATE_DIR / "stitch_sync.log"
CN_TZ = timezone(timedelta(hours=8))


def _log(msg: str) -> None:
    STATE_DIR.mkdir(parents=True, exist_ok=True)
    ts = datetime.now(CN_TZ).strftime("%Y-%m-%d %H:%M:%S")
    line = f"[{ts}] {msg}"
    print(line)
    with LOG_FILE.open("a", encoding="utf-8") as fh:
        fh.write(line + "\n")


def _load_state() -> dict:
    try:
        return json.loads(STATE_FILE.read_text(encoding="utf-8"))
    except Exception:
        return {}


def _save_state(state: dict) -> None:
    STATE_DIR.mkdir(parents=True, exist_ok=True)
    STATE_FILE.write_text(json.dumps(state, ensure_ascii=False, indent=2), encoding="utf-8")


def fetch_remote_audit(ssh_host: str, remote_script: str, days: int, journal_hours: int) -> dict:
    cmd = [
        "ssh", "-o", "BatchMode=yes", "-o", "ConnectTimeout=12", ssh_host,
        f"python3 {remote_script} --days {int(days)} --journal-hours {int(journal_hours)}",
    ]
    raw = subprocess.check_output(cmd, text=True, timeout=45)
    return json.loads(raw)


def _signal_fingerprint(audit: dict) -> str:
    # Hash monotonic watermarks + cumulative space counts so quiet hours with sliding-window expirations cleanly SKIP
    stable = {
        "watermarks": audit.get("watermarks", {}),
        "spaces_funnel": audit.get("spaces_funnel", []),
        "ai_errors_cnt": len(audit.get("ai_errors", [])),
        "client_errors_cnt": len(audit.get("client_errors", [])),
    }
    return hashlib.sha256(json.dumps(stable, sort_keys=True, ensure_ascii=False).encode("utf-8")).hexdigest()[:16]


def push_context(workspace_id: str, audit: dict, *, dry_run: bool = False) -> dict:
    today = datetime.now(CN_TZ).strftime("%Y-%m-%d")
    content_obj = {
        "schema": (
            "JSON object: {window_days, spaces_funnel, ux_funnel, personal_bar_sessions, "
            "client_errors, ai_usage_by_day, ai_errors, journal_highlights}"
        ),
        **audit,
    }
    desc = (
        f"Daily production telemetry, UX funnel events, personal-bar sessions, and error log ({today}, "
        f"last {audit.get('window_days', 1)}d)"
    )
    payload = {
        "dataSource": "manual",
        "description": desc,
        "data": {"content": json.dumps(content_obj, ensure_ascii=False, indent=2)},
    }
    cmd = ["stitch", "create", "context", "-w", workspace_id, "--json", json.dumps(payload, ensure_ascii=False)]
    if dry_run:
        cmd.append("--dry-run")
    res = subprocess.run(cmd, capture_output=True, text=True, timeout=60)
    if res.returncode != 0:
        raise RuntimeError(f"stitch create context failed ({res.returncode}): {res.stderr or res.stdout}")
    return json.loads(res.stdout)


def maybe_push_clean_code(repo_dir: Path, workspace_id: str, state: dict, *, dry_run: bool = False) -> bool:
    head = subprocess.check_output(["git", "-C", str(repo_dir), "rev-parse", "--short", "HEAD"], text=True).strip()
    if state.get("last_code_sha") == head:
        return False
    with tempfile.TemporaryDirectory(prefix="sp-stitch-code-") as tmp:
        zip_path = Path(tmp) / f"shared-pour-{head}.zip"
        subprocess.check_call(["git", "-C", str(repo_dir), "archive", "--format=zip", "HEAD", "-o", str(zip_path)])
        listing = subprocess.check_output(["unzip", "-l", str(zip_path)], text=True)
        for forbidden in ("secrets.h", ".env", ".sqlite3"):
            if forbidden in listing:
                raise RuntimeError(f"Aborted code upload: forbidden file {forbidden} found in archive")
        cmd = [
            "stitch", "upload", "code", str(zip_path),
            "-w", workspace_id,
            "-n", f"SharedPour-{head}",
            "--description", f"Sanitized git archive snapshot at commit {head}",
            "-y", "--json",
        ]
        if dry_run:
            cmd.append("--dry-run")
        res = subprocess.run(cmd, capture_output=True, text=True, timeout=90)
        if res.returncode != 0:
            raise RuntimeError(f"stitch upload code failed ({res.returncode}): {res.stderr or res.stdout}")
    if not dry_run:
        state["last_code_sha"] = head
    return True


def trigger_loop_insights(workspace_id: str, loop_id: str, *, dry_run: bool = False) -> str:
    if dry_run:
        return "dry-run"
    cmd = ["stitch", "generate", "insights", "-w", workspace_id, "--loop", loop_id, "--json"]
    res = subprocess.run(cmd, capture_output=True, text=True, timeout=60)
    if res.returncode != 0:
        raise RuntimeError(f"stitch generate insights failed ({res.returncode}): {res.stderr or res.stdout}")
    data = (json.loads(res.stdout) or {}).get("data") or {}
    return str(data.get("executionId") or data.get("state") or "queued")


def main() -> int:
    ap = argparse.ArgumentParser(description="Sync Shared Pour production telemetry & code into Stitch Loop")
    ap.add_argument("-w", "--workspace", default=os.environ.get("SHARED_POUR_STITCH_WS", DEFAULT_WORKSPACE))
    ap.add_argument("--ssh-host", default=DEFAULT_SSH_HOST)
    ap.add_argument("--days", type=int, default=2)
    ap.add_argument("--journal-hours", type=int, default=24)
    ap.add_argument("--repo", default=str(Path(__file__).resolve().parent.parent))
    ap.add_argument("--sync-code", action="store_true")
    ap.add_argument("--trigger-insights", action="store_true")
    ap.add_argument("--trigger-loop", default="Tc-vm7Fatbs")
    ap.add_argument("--trigger-cooldown-min", type=int, default=20)
    ap.add_argument("--force", action="store_true")
    ap.add_argument("--dry-run", action="store_true")
    args = ap.parse_args()

    state = _load_state()
    try:
        audit = fetch_remote_audit(args.ssh_host, DEFAULT_REMOTE_AUDIT, args.days, args.journal_hours)
        fp = _signal_fingerprint(audit)
        if not args.force and state.get("last_audit_fp") == fp:
            _log(f"SKIP unchanged telemetry fp={fp}")
        else:
            out = push_context(args.workspace, audit, dry_run=args.dry_run)
            cid = (out.get("data") or {}).get("id", "dry-run")
            _log(
                f"PUSHED context={cid} fp={fp} spaces={len(audit.get('spaces_funnel', []))} "
                f"ux_groups={len(audit.get('ux_funnel', []))} client_errs={len(audit.get('client_errors', []))} "
                f"ai_errs={len(audit.get('ai_errors', []))} dry_run={args.dry_run}"
            )
            now_ms = int(time.time() * 1000)
            if not args.dry_run:
                state["last_audit_fp"] = fp
                state["last_sync_ms"] = now_ms
            if args.trigger_insights and args.trigger_loop:
                last_trig = int(state.get("last_trigger_ms") or 0)
                if now_ms - last_trig >= args.trigger_cooldown_min * 60_000:
                    exec_id = trigger_loop_insights(args.workspace, args.trigger_loop, dry_run=args.dry_run)
                    _log(f"TRIGGERED insights loop={args.trigger_loop} exec={exec_id} dry_run={args.dry_run}")
                    if not args.dry_run:
                        state["last_trigger_ms"] = now_ms

        if args.sync_code:
            uploaded = maybe_push_clean_code(Path(args.repo), args.workspace, state, dry_run=args.dry_run)
            if uploaded:
                _log(f"PUSHED code snapshot sha={state.get('last_code_sha', 'dry-run')} dry_run={args.dry_run}")

        if not args.dry_run:
            _save_state(state)
        return 0
    except Exception as exc:
        _log(f"ERROR {exc}")
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
