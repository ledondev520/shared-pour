#!/usr/bin/env python3
"""Serial Safe Auto-Dispatcher for Stitch Loop cloud iterations.

Eliminates two semi-manual bottlenecks at once:
1. Automatically clicks Start on the top-1 safe Active Stitch Loop insight (capped daily).
2. Enforces strict 1-at-a-time serialization (only dispatches when 0 open stitch/* PRs and
   0 In-progress cloud runs exist), preventing same-file parallel PR merge conflicts.
"""
from __future__ import annotations

import argparse
import json
import re
import subprocess
import sys
import time
from datetime import datetime, timezone, timedelta
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from scripts.stitch_pr_gate import FORBIDDEN_FILES, FORBIDDEN_PREFIXES

DEFAULT_WORKSPACE = "d7ddff00-ef0a-4991-829a-dda1a8ae8621"
DEFAULT_STITCH_SLUG = "ledondev520/sharedpour"
DEFAULT_GH_REPO = "ledondev520/shared-pour"
DEFAULT_EGO_PROFILE = "Profile 6"
DEFAULT_MAX_DAILY = 4
COOLDOWN_SECONDS = 6 * 3600  # Don't re-dispatch the same insight within 6h

STATE_DIR = Path.home() / ".local" / "state" / "shared-pour"
STATE_FILE = STATE_DIR / "stitch_dispatch_state.json"
LOG_FILE = STATE_DIR / "stitch_dispatch.log"
CN_TZ = timezone(timedelta(hours=8))

# Product-specific redlines that must never be auto-dispatched without human review.
REDLINE_SPEC_PATTERNS = (
    re.compile(r"(?:replace|strip|remove)s?\s+the\s+five\s+static\s+(?:svg\s+)?(?:grind\s+)?swatches", re.I),
    re.compile(r"strictly\s+read-?only|main\s+bar\s+guests\s+silently\s+mutate", re.I),
    re.compile(r"Leon\s*教练点评|粉床观察：", re.I),
    re.compile(r"DROP\s+TABLE|ALTER\s+TABLE|TRUNCATE\s+TABLE", re.I),
    re.compile(r"content-visibility\s*:\s*auto", re.I),
)

FILE_REF_RE = re.compile(r"(?:\.github|firmware|scripts|server|tests)/[A-Za-z0-9_./-]+")
PRIORITY_RANK = {"P0": 0, "P1": 1, "P2": 2, "P3": 3}


def _log(msg: str) -> None:
    STATE_DIR.mkdir(parents=True, exist_ok=True)
    ts = datetime.now(CN_TZ).strftime("%Y-%m-%d %H:%M:%S")
    line = f"[{ts}] {msg}"
    print(line)
    with LOG_FILE.open("a", encoding="utf-8") as fh:
        fh.write(line + "\n")


def _today_cn() -> str:
    return datetime.now(CN_TZ).strftime("%Y-%m-%d")


def _load_state() -> dict:
    try:
        return json.loads(STATE_FILE.read_text(encoding="utf-8"))
    except Exception:
        return {}


def _save_state(state: dict) -> None:
    STATE_DIR.mkdir(parents=True, exist_ok=True)
    STATE_FILE.write_text(json.dumps(state, ensure_ascii=False, indent=2), encoding="utf-8")


def _extract_loop_id(insight: dict) -> str:
    for key in ("goals", "priorities", "loops"):
        vals = insight.get(key) or []
        if isinstance(vals, list) and vals:
            first = vals[0]
            if isinstance(first, dict):
                raw = first.get("id") or first.get("name") or ""
            else:
                raw = str(first)
            if raw:
                return raw.rstrip("/").split("/")[-1]
    return ""


def _solution_insight_ids(sol: dict) -> list[str]:
    out: list[str] = []
    for ref in sol.get("insights") or []:
        if isinstance(ref, dict):
            val = ref.get("id") or ref.get("name") or ""
        else:
            val = str(ref)
        if val:
            out.append(val.rstrip("/").split("/")[-1])
    return out


def _solution_rank(sol: dict) -> int:
    info = sol.get("solutionSetInfo") or {}
    r = info.get("recommendedRank")
    return int(r) if isinstance(r, int) and r > 0 else 99


def evaluate_candidate(insight: dict, solution: dict | None, *, recently_dispatched: set[str]) -> tuple[bool, str]:
    iid = str(insight.get("id") or "")
    state = str(insight.get("state") or "").upper()
    if state != "ACTIVE":
        return False, f"state={state}"
    if iid in recently_dispatched:
        return False, "recently_dispatched"
    if not solution:
        return False, "no_solution"

    spec = solution.get("spec") or {}
    spec_text = "\n".join(
        str(x or "")
        for x in (
            insight.get("title"),
            insight.get("description"),
            solution.get("title"),
            spec.get("summary") if isinstance(spec, dict) else "",
            spec.get("specMarkdown") if isinstance(spec, dict) else str(spec),
        )
    )

    for pat in REDLINE_SPEC_PATTERNS:
        if pat.search(spec_text):
            return False, f"redline_match:{pat.pattern[:32]}"

    # Inspect referenced paths in the solution spec against protected paths
    for raw_path in FILE_REF_RE.findall(spec_text):
        path = raw_path.split(":")[0].rstrip(".,;)`'\"")
        if path in FORBIDDEN_FILES or any(path.startswith(pref) for pref in FORBIDDEN_PREFIXES):
            return False, f"protected_path:{path}"

    # Check scope / risk hints if explicitly flagged Large or High risk
    comp = solution.get("comparisonData") or {}
    risk = str(comp.get("risk") or "").upper()
    scope = str(comp.get("scope") or "").upper()
    if "HIGH" in risk:
        return False, f"high_risk:{risk}"
    if "LARGE" in scope:
        return False, f"large_scope:{scope}"

    return True, "safe"


def pick_next_candidate(
    insights: list[dict],
    solutions: list[dict],
    *,
    recently_dispatched: set[str],
    allowed_loops: set[str] | None = None,
) -> tuple[dict | None, dict | None, list[str]]:
    sol_by_insight: dict[str, list[dict]] = {}
    for sol in solutions:
        for iid in _solution_insight_ids(sol):
            sol_by_insight.setdefault(iid, []).append(sol)
    for lst in sol_by_insight.values():
        lst.sort(key=_solution_rank)

    skipped: list[str] = []
    candidates: list[tuple[tuple[int, int, str], dict, dict]] = []
    for ins in insights:
        iid = str(ins.get("id") or "")
        loop_id = _extract_loop_id(ins)
        if allowed_loops and loop_id and loop_id not in allowed_loops:
            skipped.append(f"{iid[:8]}:loop_filtered({loop_id})")
            continue
        top_sol = (sol_by_insight.get(iid) or [None])[0]
        ok, reason = evaluate_candidate(ins, top_sol, recently_dispatched=recently_dispatched)
        if not ok:
            skipped.append(f"{iid[:8]}:{reason}")
            continue
        prio = PRIORITY_RANK.get(str(ins.get("priority") or "P2").upper(), 9)
        rank = _solution_rank(top_sol)
        created = str(ins.get("createTime") or "")
        # Prefer higher priority (P1 before P2), rank 1, newest first (negated via sort key)
        candidates.append(((prio, rank, ""), ins, top_sol))
        candidates[-1] = ((prio, rank, created), ins, top_sol)

    if not candidates:
        return None, None, skipped
    # Sort by priority asc, rank asc, createTime desc
    candidates.sort(key=lambda item: (item[0][0], item[0][1], "" if not item[0][2] else "".join(chr(255 - ord(c)) for c in item[0][2][:19])))
    _, best_ins, best_sol = candidates[0]
    return best_ins, best_sol, skipped


def _run_json(cmd: list[str], timeout: int = 45) -> object:
    raw = subprocess.check_output(cmd, text=True, timeout=timeout)
    return json.loads(raw)


def _list_open_stitch_prs(gh_repo: str) -> list[dict]:
    prs = _run_json(
        ["gh", "pr", "list", "--repo", gh_repo, "--state", "open", "--json", "number,title,headRefName,mergeable,mergeStateStatus"],
        timeout=25,
    )
    return [p for p in (prs or []) if str(p.get("headRefName") or "").startswith("stitch/")]


def _try_update_behind_pr(gh_repo: str, pr: dict) -> str:
    num = pr.get("number")
    ms = str(pr.get("mergeStateStatus") or "").upper()
    if ms == "BEHIND":
        res = subprocess.run(["gh", "pr", "update-branch", str(num), "--repo", gh_repo], capture_output=True, text=True, timeout=30)
        return "updated_branch" if res.returncode == 0 else "update_branch_failed"
    return ms or str(pr.get("mergeable") or "OPEN")


def _trigger_start_in_ego(stitch_slug: str, loop_id: str, insight_id: str, ego_profile: str) -> tuple[bool, str]:
    target_url = f"https://stitch.google.com/loop/{stitch_slug}/loops/{loop_id}/insights/{insight_id}"
    loop_url = f"https://stitch.google.com/loop/{stitch_slug}/loops/{loop_id}"
    js = f"""
const task = await createTaskSpace("stitch-auto-dispatch", {{ profileId: {json.dumps(ego_profile)} }});
try {{
  const page = task.page("p1");
  await page.goto({json.dumps(loop_url)});
  await page.waitForLoadState("networkidle").catch(() => {{}});
  await new Promise(r => setTimeout(r, 2500));
  const loopSnap = await page.snapshot();
  if (/role:button\\[name="In progress [1-9]/.test(loopSnap)) {{
    console.log("RESULT:BUSY_LOOP");
    return;
  }}
  await page.goto({json.dumps(target_url)});
  await page.waitForLoadState("networkidle").catch(() => {{}});
  await new Promise(r => setTimeout(r, 2500));
  const snap = await page.snapshot();
  if (/image "In progress"|role:button\\[name="Starting/.test(snap)) {{
    console.log("RESULT:ALREADY_RUNNING");
    return;
  }}
  const m = snap.match(/(@\\d+) role:button\\[name="Start"\\]/) || snap.match(/button (@\\d+) "Start"/);
  if (!m) {{
    console.log("RESULT:NO_START_BUTTON");
    return;
  }}
  await page.click(m[1]);
  await new Promise(r => setTimeout(r, 2500));
  console.log("RESULT:STARTED:" + m[1]);
}} finally {{
  await task.finish({{ keep: [] }});
}}
"""
    res = subprocess.run(["ego-browser", "nodejs"], input=js, capture_output=True, text=True, timeout=60)
    out = (res.stdout or "") + "\n" + (res.stderr or "")
    for line in out.splitlines():
        if line.startswith("RESULT:"):
            tag = line.split("RESULT:", 1)[1].strip()
            return tag.startswith("STARTED"), tag
    return False, f"ego_rc={res.returncode}:{out.strip()[-180:]}"


def main() -> int:
    ap = argparse.ArgumentParser(description="Serial safe Stitch Loop cloud task dispatcher")
    ap.add_argument("-w", "--workspace", default=DEFAULT_WORKSPACE)
    ap.add_argument("--stitch-slug", default=DEFAULT_STITCH_SLUG)
    ap.add_argument("--gh-repo", default=DEFAULT_GH_REPO)
    ap.add_argument("--ego-profile", default=DEFAULT_EGO_PROFILE)
    ap.add_argument("--max-daily", type=int, default=DEFAULT_MAX_DAILY)
    ap.add_argument("--loops", default="", help="Optional comma-separated allowlist of loop IDs")
    ap.add_argument("--dry-run", action="store_true")
    args = ap.parse_args()

    state = _load_state()
    today = _today_cn()
    if state.get("day") != today:
        state["day"] = today
        state["daily_count"] = 0

    try:
        if int(state.get("daily_count") or 0) >= args.max_daily:
            _log(f"SKIP daily_cap_reached ({state['daily_count']}/{args.max_daily})")
            return 0

        open_prs = _list_open_stitch_prs(args.gh_repo)
        if open_prs:
            pr0 = open_prs[0]
            act = _try_update_behind_pr(args.gh_repo, pr0) if not args.dry_run else "dry_run"
            _log(f"WAIT open_stitch_prs={len(open_prs)} top=#{pr0.get('number')} status={act}")
            return 0

        ins_resp = _run_json(["stitch", "find", "insights", "-w", args.workspace, "--limit", "20", "--json"])
        sol_resp = _run_json(["stitch", "find", "solutions", "-w", args.workspace, "--limit", "30", "--json"])
        insights = (ins_resp.get("data") or {}).get("items") or []
        solutions = (sol_resp.get("data") or {}).get("items") or []

        now_ts = int(time.time())
        dispatched_map: dict = state.get("dispatched") or {}
        recently = {iid for iid, ts in dispatched_map.items() if now_ts - int(ts or 0) < COOLDOWN_SECONDS}
        allowed_loops = {s.strip() for s in args.loops.split(",") if s.strip()} or None

        ins, sol, skipped = pick_next_candidate(
            insights, solutions, recently_dispatched=recently, allowed_loops=allowed_loops
        )
        if not ins or not sol:
            _log(f"SKIP no_safe_candidate skipped={len(skipped)} sample={skipped[:4]}")
            return 0

        iid = str(ins.get("id"))
        loop_id = _extract_loop_id(ins)
        if not loop_id:
            _log(f"SKIP missing_loop_id insight={iid[:8]}")
            return 0

        if args.dry_run:
            _log(
                f"DRY_RUN pick insight={iid[:8]} loop={loop_id} prio={ins.get('priority')} "
                f"title={ins.get('title')!r} sol={sol.get('title')!r} skipped={len(skipped)}"
            )
            return 0

        ok, detail = _trigger_start_in_ego(args.stitch_slug, loop_id, iid, args.ego_profile)
        if ok:
            dispatched_map[iid] = now_ts
            # Prune entries older than 7 days
            state["dispatched"] = {k: v for k, v in dispatched_map.items() if now_ts - int(v or 0) < 7 * 86400}
            state["daily_count"] = int(state.get("daily_count") or 0) + 1
            state["last_dispatch_ms"] = int(time.time() * 1000)
            _save_state(state)
            _log(
                f"DISPATCHED ({state['daily_count']}/{args.max_daily}) insight={iid[:8]} "
                f"loop={loop_id} prio={ins.get('priority')} title={ins.get('title')!r}"
            )
            return 0

        _log(f"SKIP dispatch_deferred insight={iid[:8]} reason={detail}")
        return 0
    except Exception as exc:
        _log(f"ERROR {exc}")
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
