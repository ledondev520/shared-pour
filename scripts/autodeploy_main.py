#!/usr/bin/env python3
"""Guarded auto-deploy: watches origin/main, verifies CI green + local restraint tests,
rsyncs server/ to sfo-vps, verifies healthz, and auto-rolls back on any health failure."""
from __future__ import annotations

import argparse
import json
import subprocess
import sys
import time
import urllib.request
from datetime import datetime, timezone, timedelta
from pathlib import Path

STATE_DIR = Path.home() / ".local" / "state" / "shared-pour"
STATE_FILE = STATE_DIR / "autodeploy_state.json"
LOG_FILE = STATE_DIR / "autodeploy.log"
CN_TZ = timezone(timedelta(hours=8))
DEFAULT_REPO = Path("/Users/stans/Cursor/shared-pour")
DEFAULT_GH_REPO = "ledondev520/shared-pour"
DEFAULT_SSH_HOST = "sfo-vps"
DEFAULT_REMOTE_DIR = "/opt/bookoo-collector/server/"
DEFAULT_PUBLIC_URL = "https://withkeya.com/coffee/"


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


def _run(cmd: list[str], *, cwd: Path | None = None, timeout: int = 90) -> str:
    res = subprocess.run(cmd, cwd=str(cwd) if cwd else None, capture_output=True, text=True, timeout=timeout)
    if res.returncode != 0:
        raise RuntimeError(f"cmd failed ({res.returncode}): {' '.join(cmd)}\n{(res.stderr or res.stdout).strip()[:400]}")
    return res.stdout.strip()


def _remote_main_sha(repo: Path) -> str:
    out = _run(["git", "ls-remote", "origin", "refs/heads/main"], cwd=repo, timeout=20)
    if not out:
        raise RuntimeError("empty ls-remote for origin/main")
    return out.split()[0]


def _check_run_status(gh_repo: str, sha: str, name: str = "test") -> tuple[bool, str]:
    raw = _run(["gh", "api", f"repos/{gh_repo}/commits/{sha}/check-runs"], timeout=25)
    runs = (json.loads(raw) or {}).get("check_runs") or []
    matched = [r for r in runs if r.get("name") == name]
    if not matched:
        return False, "no_check_run_yet"
    latest = sorted(matched, key=lambda r: r.get("id", 0))[-1]
    status = latest.get("status") or ""
    conclusion = latest.get("conclusion") or ""
    if status != "completed":
        return False, f"ci_{status}"
    return conclusion == "success", f"ci_{conclusion}"


def _ci_test_passed(gh_repo: str, sha: str) -> tuple[bool, str]:
    ok, state = _check_run_status(gh_repo, sha, "test")
    if ok or state != "no_check_run_yet":
        return ok, state
    # PRs merged by GITHUB_TOKEN do not trigger push workflows on main; verify via the merged PR's head CI.
    raw = _run(["gh", "api", f"repos/{gh_repo}/commits/{sha}/pulls"], timeout=25)
    pulls = json.loads(raw) or []
    for pr in pulls:
        if not pr.get("merged_at"):
            continue
        head = pr.get("head") or {}
        head_sha = head.get("sha") or ""
        head_ref = head.get("ref") or ""
        if not head_sha or not head_ref.startswith("stitch/"):
            continue
        t_ok, t_st = _check_run_status(gh_repo, head_sha, "test")
        m_ok, m_st = _check_run_status(gh_repo, head_sha, "auto-merge")
        if t_ok and m_ok:
            return True, f"pr#{pr.get('number')}_ci_success"
        return False, f"pr#{pr.get('number')}_{t_st}_{m_st}"
    return False, "no_check_run_yet"


def _local_verify(repo: Path) -> None:
    for js in sorted((repo / "server" / "web").glob("*.js")):
        _run(["node", "--check", str(js)], cwd=repo, timeout=15)
    _run(
        [sys.executable, "-m", "unittest", "tests.test_ui_restraint", "tests.test_stitch_pr_gate"],
        cwd=repo,
        timeout=30,
    )


def _sync_and_restart(repo: Path, ssh_host: str, remote_dir: str, public_url: str) -> None:
    _run(
        [
            "rsync", "-az",
            "--exclude", "__pycache__",
            "--exclude", "*.pyc",
            "--exclude", ".DS_Store",
            f"{repo / 'server'}/",
            f"{ssh_host}:{remote_dir}",
        ],
        timeout=60,
    )
    out = _run(
        [
            "ssh", "-o", "BatchMode=yes", "-o", "ConnectTimeout=12", ssh_host,
            "sudo systemctl restart bookoo-collector && sleep 1 && systemctl is-active bookoo-collector && curl -fsS http://127.0.0.1:8920/healthz",
        ],
        timeout=35,
    )
    if "active" not in out or '"ok"' not in out:
        raise RuntimeError(f"unexpected health output: {out}")
    with urllib.request.urlopen(public_url, timeout=15) as resp:
        if resp.status != 200:
            raise RuntimeError(f"public url status {resp.status}")


def main() -> int:
    ap = argparse.ArgumentParser(description="Auto-deploy CI-green origin/main to sfo-vps")
    ap.add_argument("--repo", default=str(DEFAULT_REPO))
    ap.add_argument("--gh-repo", default=DEFAULT_GH_REPO)
    ap.add_argument("--ssh-host", default=DEFAULT_SSH_HOST)
    ap.add_argument("--remote-dir", default=DEFAULT_REMOTE_DIR)
    ap.add_argument("--public-url", default=DEFAULT_PUBLIC_URL)
    ap.add_argument("--seed-current", action="store_true", help="Record current HEAD as deployed without restarting")
    args = ap.parse_args()

    repo = Path(args.repo)
    state = _load_state()
    try:
        if args.seed_current:
            cur = _run(["git", "rev-parse", "HEAD"], cwd=repo)
            state["last_deployed_sha"] = cur
            state["last_deploy_ms"] = int(time.time() * 1000)
            _save_state(state)
            _log(f"SEEDED last_deployed_sha={cur[:7]}")
            return 0

        remote_sha = _remote_main_sha(repo)
        prev_sha = state.get("last_deployed_sha") or ""
        if remote_sha == prev_sha:
            _log(f"SKIP unchanged main sha={remote_sha[:7]}")
            return 0

        ci_ok, ci_state = _ci_test_passed(args.gh_repo, remote_sha)
        if not ci_ok:
            _log(f"WAIT sha={remote_sha[:7]} reason={ci_state}")
            return 0

        dirty = _run(["git", "status", "--porcelain"], cwd=repo)
        if dirty:
            _log(f"SKIP dirty local repo sha={remote_sha[:7]}")
            return 0

        local_before = _run(["git", "rev-parse", "HEAD"], cwd=repo)
        _run(["git", "fetch", "origin", "main"], cwd=repo, timeout=30)
        _run(["git", "checkout", "main"], cwd=repo, timeout=15)
        _run(["git", "merge", "--ff-only", "origin/main"], cwd=repo, timeout=15)

        try:
            _local_verify(repo)
            _sync_and_restart(repo, args.ssh_host, args.remote_dir, args.public_url)
        except Exception as deploy_err:
            _log(f"DEPLOY_FAILED sha={remote_sha[:7]} err={deploy_err}; attempting rollback to {local_before[:7]}")
            try:
                _run(["git", "reset", "--hard", local_before], cwd=repo, timeout=15)
                _sync_and_restart(repo, args.ssh_host, args.remote_dir, args.public_url)
                _log(f"ROLLBACK_OK restored={local_before[:7]}")
            except Exception as rb_err:
                _log(f"ROLLBACK_FAILED err={rb_err}")
            return 1

        state["last_deployed_sha"] = remote_sha
        state["last_deploy_ms"] = int(time.time() * 1000)
        _save_state(state)
        _log(f"DEPLOYED sha={remote_sha[:7]} (prev={local_before[:7]})")
        return 0
    except Exception as exc:
        _log(f"ERROR {exc}")
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
