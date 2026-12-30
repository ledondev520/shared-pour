#!/usr/bin/env python3
"""Safety gate for auto-merging Stitch Loop cloud PRs (stitch/* -> main).

Exits 0 when safe to auto-merge, 2 when blocked for human review, 1 on usage/runtime error.
"""
from __future__ import annotations

import argparse
import json
import re
import subprocess
import sys
from pathlib import Path

FORBIDDEN_PREFIXES = (
    ".github/",
    "firmware/",
)

FORBIDDEN_FILES = {
    "scripts/stitch_pr_gate.py",
    "scripts/autodeploy_main.py",
    "scripts/stitch_auto_dispatch.py",
    "server/auth.py",
    "server/email_auth.py",
    "server/spaces.py",
    "server/store.py",
}

DANGEROUS_SQL_RE = re.compile(
    r"\b(?:DROP\s+TABLE|ALTER\s+TABLE|TRUNCATE\s+TABLE|DELETE\s+FROM\s+(?:brews|beans|spaces|users|brew_comments))\b",
    re.IGNORECASE,
)

TEST_DEF_RE = re.compile(r"^\s*def\s+(test_[A-Za-z0-9_]+)\s*\(", re.MULTILINE)

MAX_CHANGED_FILES = 10
MAX_CHANGED_LINES = 700


def evaluate_pr_gate(
    *,
    branch: str,
    is_fork: bool,
    is_draft: bool,
    changed_files: list[str],
    total_changed_lines: int,
    base_restraint_src: str | None = None,
    head_restraint_src: str | None = None,
    added_server_py_lines: list[str] | None = None,
) -> dict:
    reasons: list[str] = []

    if is_fork:
        reasons.append("仅允许同仓库分支自动合入，忽略来自外部 fork 的 PR")
    if is_draft:
        reasons.append("PR 仍处于草稿状态")
    if not branch.startswith("stitch/"):
        reasons.append(f"分支 {branch!r} 不属于 stitch/ 云端分支")
    if not changed_files:
        reasons.append("未检测到任何文件改动")

    blocked_paths: list[str] = []
    for path in changed_files:
        norm = path.strip()
        while norm.startswith("./"):
            norm = norm[2:]
        if norm in FORBIDDEN_FILES or any(norm.startswith(p) for p in FORBIDDEN_PREFIXES):
            blocked_paths.append(norm)
    if blocked_paths:
        reasons.append("触及受保护核心文件（需人工确认）：" + "、".join(blocked_paths))

    if len(changed_files) > MAX_CHANGED_FILES:
        reasons.append(f"改动文件数 {len(changed_files)} 超过自动合入上限 {MAX_CHANGED_FILES}")
    if total_changed_lines > MAX_CHANGED_LINES:
        reasons.append(f"改动总行数 {total_changed_lines} 超过自动合入上限 {MAX_CHANGED_LINES}")

    if "tests/test_ui_restraint.py" in changed_files:
        base_tests = set(TEST_DEF_RE.findall(base_restraint_src or ""))
        head_tests = set(TEST_DEF_RE.findall(head_restraint_src or ""))
        removed = sorted(base_tests - head_tests)
        if removed:
            reasons.append("删除了既有红线守卫单测：" + "、".join(removed))

    for ln in added_server_py_lines or []:
        if DANGEROUS_SQL_RE.search(ln):
            reasons.append("后端改动包含高危建表/删表/删库 SQL，需人工确认")
            break

    return {
        "allowed": len(reasons) == 0,
        "reasons": reasons,
        "changed_files": len(changed_files),
        "total_changed_lines": total_changed_lines,
    }


def _git_out(repo: Path, args: list[str]) -> str:
    return subprocess.check_output(["git", "-C", str(repo), *args], text=True)


def _git_show_optional(repo: Path, rev_path: str) -> str | None:
    res = subprocess.run(["git", "-C", str(repo), "show", rev_path], capture_output=True, text=True)
    return res.stdout if res.returncode == 0 else None


def inspect_git_range(repo: Path, base: str, head: str, branch: str, is_fork: bool, is_draft: bool) -> dict:
    numstat = _git_out(repo, ["diff", "--numstat", f"{base}...{head}"])
    changed_files: list[str] = []
    total_lines = 0
    for row in numstat.splitlines():
        parts = row.split("\t")
        if len(parts) < 3:
            continue
        add_s, del_s, path = parts[0], parts[1], parts[-1]
        changed_files.append(path)
        if add_s.isdigit():
            total_lines += int(add_s)
        if del_s.isdigit():
            total_lines += int(del_s)

    base_restraint = None
    head_restraint = None
    if "tests/test_ui_restraint.py" in changed_files:
        base_restraint = _git_show_optional(repo, f"{base}:tests/test_ui_restraint.py")
        head_restraint = _git_show_optional(repo, f"{head}:tests/test_ui_restraint.py")

    added_server_py: list[str] = []
    py_files = [p for p in changed_files if p.startswith("server/") and p.endswith(".py")]
    if py_files:
        diff_txt = _git_out(repo, ["diff", "-U0", f"{base}...{head}", "--", *py_files])
        for ln in diff_txt.splitlines():
            if ln.startswith("+") and not ln.startswith("+++"):
                added_server_py.append(ln[1:])

    return evaluate_pr_gate(
        branch=branch,
        is_fork=is_fork,
        is_draft=is_draft,
        changed_files=changed_files,
        total_changed_lines=total_lines,
        base_restraint_src=base_restraint,
        head_restraint_src=head_restraint,
        added_server_py_lines=added_server_py,
    )


def main() -> int:
    ap = argparse.ArgumentParser(description="Gate Stitch Loop PR auto-merge")
    ap.add_argument("--repo", default=".")
    ap.add_argument("--base", default="origin/main")
    ap.add_argument("--head", default="HEAD")
    ap.add_argument("--branch", required=True)
    ap.add_argument("--is-fork", action="store_true")
    ap.add_argument("--is-draft", action="store_true")
    args = ap.parse_args()

    verdict = inspect_git_range(
        Path(args.repo),
        base=args.base,
        head=args.head,
        branch=args.branch,
        is_fork=args.is_fork,
        is_draft=args.is_draft,
    )
    print(json.dumps(verdict, ensure_ascii=False))
    return 0 if verdict["allowed"] else 2


if __name__ == "__main__":
    raise SystemExit(main())
