"""Scale-free web timer & quick manual pour-over brew creation without polluting hardware samples."""
import json
import math
import re
import time
from contextlib import closing

from server import beans, cache_media, notebook, spaces

RE_BREW_DELETE = re.compile(r"/api/brews/([1-9][0-9]*)/delete\Z")


def _clean_float(val, name: str, lo: float, hi: float, *, allow_none: bool = True) -> float | None:
    if val is None or val == "":
        if allow_none:
            return None
        raise ValueError(f"请填写{name}")
    try:
        num = float(val)
    except (TypeError, ValueError):
        raise ValueError(f"{name}格式不正确") from None
    if not math.isfinite(num) or not lo <= num <= hi:
        raise ValueError(f"{name}需在 {lo:g}–{hi:g} 之间")
    return round(num, 1)


def build_stage_points(stages: list[dict], duration_s: float, final_g: float) -> list[list[int]]:
    """Convert recorded pour stages into smooth compact [t_ms, w_cg, f_cgps] points."""
    clean: list[dict] = []
    prev_end = 0.0
    prev_g = 0.0
    for raw in stages[:12]:
        if not isinstance(raw, dict):
            continue
        tg = _clean_float(raw.get("target_g"), "分段克重", 1.0, 2000.0, allow_none=False)
        st = _clean_float(raw.get("start_s", prev_end), "起手时间", 0.0, 1200.0, allow_none=False)
        en = _clean_float(raw.get("end_s", st + 10.0), "停水时间", 0.0, 1200.0, allow_none=False)
        st = max(prev_end, st)
        en = max(st + 2.0, en)
        tg = max(prev_g + 1.0, tg)
        clean.append({"start_s": st, "end_s": en, "start_g": prev_g, "end_g": tg})
        prev_end = en
        prev_g = tg

    if not clean:
        return build_quick_points(duration_s, final_g, pour_count=3)

    total_s = max(float(duration_s), clean[-1]["end_s"] + 4.0)
    if final_g > clean[-1]["end_g"]:
        clean[-1]["end_g"] = final_g
    step_s = max(1.0, total_s / 90.0)
    pts: list[list[int]] = [[0, 0, 0]]
    t = step_s
    while t < total_s:
        w, fl = _sample_at(clean, t)
        pts.append([int(round(t * 1000)), int(round(w * 100)), int(round(fl * 100))])
        t += step_s
    last_w = max(final_g, clean[-1]["end_g"])
    pts.append([int(round(total_s * 1000)), int(round(last_w * 100)), 0])
    return pts


def _sample_at(stages: list[dict], sec: float) -> tuple[float, float]:
    w = 0.0
    for st in stages:
        if sec < st["start_s"]:
            return w, 0.0
        if sec <= st["end_s"]:
            dur = max(1.0, st["end_s"] - st["start_s"])
            frac = (sec - st["start_s"]) / dur
            cur_w = st["start_g"] + (st["end_g"] - st["start_g"]) * frac
            return cur_w, (st["end_g"] - st["start_g"]) / dur
        w = st["end_g"]
    return w, 0.0


def build_quick_points(duration_s: float, final_g: float, pour_count: int = 3) -> list[list[int]]:
    """Synthesize a clean multi-stage reference curve for 10-second manual logging."""
    cnt = max(1, min(10, int(pour_count or 3)))
    total_s = max(20.0, min(900.0, float(duration_s)))
    drawdown_s = min(35.0, max(12.0, total_s * 0.22))
    active_s = max(10.0, total_s - drawdown_s)
    stages: list[dict] = []
    if cnt == 1:
        stages.append({"start_s": 0.0, "end_s": active_s, "start_g": 0.0, "end_g": final_g})
    elif cnt == 3:
        g1 = round(final_g * 0.19, 1)
        g2 = round(final_g * 0.58, 1)
        t1 = min(14.0, active_s * 0.14)
        p1 = min(40.0, active_s * 0.36)
        t2 = min(p1 + 26.0, active_s * 0.64)
        p2 = min(t2 + 14.0, active_s * 0.76)
        stages = [
            {"start_s": 0.0, "end_s": t1, "start_g": 0.0, "end_g": g1},
            {"start_s": p1, "end_s": t2, "start_g": g1, "end_g": g2},
            {"start_s": p2, "end_s": active_s, "start_g": g2, "end_g": final_g},
        ]
    else:
        seg_span = active_s / cnt
        prev_g = 0.0
        for i in range(cnt):
            s0 = i * seg_span
            pour_dur = max(3.0, seg_span * 0.52)
            g1 = final_g if i == cnt - 1 else round(final_g * (i + 1) / cnt, 1)
            stages.append({"start_s": s0, "end_s": min(active_s, s0 + pour_dur), "start_g": prev_g, "end_g": g1})
            prev_g = g1
    return build_stage_points(
        [{"start_s": s["start_s"], "end_s": s["end_s"], "target_g": s["end_g"]} for s in stages],
        total_s,
        final_g,
    )


def clean_ble_points(raw_points: list, duration_s: float, final_g: float) -> list[list[int]]:
    """Validate and downsample real-time Web Bluetooth [t_ms, w_cg, f_cgps] points to <=360."""
    valid: list[list[int]] = []
    last_t = -1
    for p in raw_points[:3600]:
        if not isinstance(p, (list, tuple)) or len(p) < 3:
            continue
        try:
            t_ms = max(0, min(1_200_000, int(round(float(p[0])))))
            w_cg = max(-50_000, min(250_000, int(round(float(p[1])))))
            f_cg = max(-20_000, min(20_000, int(round(float(p[2])))))
        except (TypeError, ValueError):
            continue
        if t_ms < last_t:
            continue
        valid.append([t_ms, w_cg, f_cg])
        last_t = t_ms
    if len(valid) < 2:
        return build_quick_points(duration_s, final_g, pour_count=3)
    if len(valid) <= 360:
        return valid
    stride = max(1, math.ceil(len(valid) / 360))
    peak_i = max(range(len(valid)), key=lambda i: valid[i][1])
    last_i = len(valid) - 1
    return [p for i, p in enumerate(valid) if i % stride == 0 or i == peak_i or i == last_i]


def create_manual_brew(db, body: dict, *, space_id: int = 0) -> int:
    """Validate and insert a web-timer, quick-manual, or Web Bluetooth brew into brews table."""
    if not isinstance(body, dict):
        raise ValueError("参数格式不正确")
    source = str(body.get("source") or "manual").strip()
    if source not in ("web_timer", "manual", "web_ble"):
        raise ValueError("不支持的录杯模式")

    duration_s = _clean_float(body.get("duration_s"), "冲煮时长", 15.0, 900.0, allow_none=False)
    final_g = _clean_float(body.get("final_g"), "总注水量", 30.0, 2000.0, allow_none=False)
    dose_g = _clean_float(body.get("dose_g"), "粉量", 1.0, 200.0, allow_none=True)
    temp_c = _clean_float(body.get("temp_c"), "水温", 50.0, 100.0, allow_none=True)
    raw_grind = body.get("grind_eval")
    if raw_grind is None:
        grind_eval = ""
    elif not isinstance(raw_grind, str):
        raise ValueError("研磨度格式不正确")
    else:
        grind_eval = raw_grind.strip()
        if len(grind_eval) > 40:
            raise ValueError("研磨度不能超过 40 个字符")
    grind_source = "manual" if grind_eval else ""
    notes = str(body.get("notes") or "").strip()[:2000]
    bean_name = str(body.get("bean") or "").strip()[:100]
    bean_id = body.get("bean_id")
    if bean_id in ("", None):
        bean_id = None
    else:
        if type(bean_id) is not int or bean_id <= 0:
            raise ValueError("关联豆子参数无效")
        brow = db.execute("SELECT name FROM beans WHERE id=? AND space_id=?", (bean_id, int(space_id))).fetchone()
        if not brow:
            raise LookupError("关联的豆子不存在")
        if not bean_name:
            bean_name = brow["name"]

    raw_points = body.get("points")
    raw_stages = body.get("stages")
    if source == "web_ble" and isinstance(raw_points, list) and len(raw_points) >= 2:
        pts = clean_ble_points(raw_points, duration_s, final_g)
    elif isinstance(raw_stages, list) and raw_stages:
        pts = build_stage_points(raw_stages, duration_s, final_g)
    else:
        pour_count = int(body.get("pour_count") or 3)
        pts = build_quick_points(duration_s, final_g, pour_count=pour_count)

    dur_ms = int(round(max(duration_s * 1000, pts[-1][0])))
    final_cg = int(round(final_g * 100))
    now_ms = time.time_ns() // 1_000_000
    started_ms = now_ms - dur_ms
    pts_json = json.dumps(pts, separators=(",", ":"))
    dev_id = "web-ble" if source == "web_ble" else ("web-timer" if source == "web_timer" else "web-manual")

    with db:
        cur = db.execute(
            """INSERT INTO brews(
                device_id, started_ms, last_received_ms, duration_ms, final_cg,
                status, partial, has_gap, liked, notes, bean, dose_g, temp_c,
                grind_eval, grind_source,
                trimmed, bean_id, space_id, source, manual_points_json
            ) VALUES (?, ?, ?, ?, ?, 'finished', 0, 0, 0, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?)""",
            (
                dev_id, started_ms, now_ms, dur_ms, final_cg,
                notes, bean_name, dose_g, temp_c, grind_eval, grind_source,
                bean_id, int(space_id), source, pts_json,
            ),
        )
        brew_id = int(cur.lastrowid)
    return brew_id


def delete_manual_brew(db, db_path: str, brew_id: int, *, space_id: int = 0) -> None:
    row = db.execute("SELECT id, source, space_id FROM brews WHERE id=?", (int(brew_id),)).fetchone()
    if not row or int(row["space_id"]) != int(space_id):
        raise LookupError("记录不存在")
    if (row["source"] or "scale") == "scale":
        raise spaces.SpaceForbiddenError("蓝牙电子秤原始记录受保护，暂不支持直接删除")
    c_ids = [int(r["id"]) for r in db.execute("SELECT id FROM brew_comments WHERE brew_id=?", (int(brew_id),)).fetchall()]
    with db:
        db.execute("DELETE FROM brew_comments WHERE brew_id=?", (int(brew_id),))
        db.execute("DELETE FROM brew_reviews WHERE brew_id=?", (int(brew_id),))
        db.execute("DELETE FROM kv_cache WHERE key=?", (f"share_card:{int(brew_id)}",))
        db.execute("DELETE FROM brews WHERE id=?", (int(brew_id),))
    if db_path and c_ids:
        from server import comment_coach
        mdir = comment_coach.comment_media_dir(db_path)
        for cid in c_ids:
            for suffix in ("", "-guide"):
                for ext in ("jpg", "png", "webp"):
                    p = mdir / f"comment-{cid}{suffix}.{ext}"
                    p.unlink(missing_ok=True)
                    cache_media.DEFAULT_MEDIA_CACHE.invalidate_file(p)


def handle_manual_post(
    store,
    route: str,
    body,
    *,
    space_id: int,
    client_id: str,
    is_owner: bool,
    ai_on: bool,
    reviewer,
    schedule_advisor,
) -> dict | None:
    """Dispatch POST /api/brews/manual and POST /api/brews/<id>/delete."""
    if route == "/api/brews/manual":
        spaces.require_operator(space_id, is_owner, "仅吧主可以在此吧台记录冲煮")
        with closing(store.connect()) as db:
            brew_id = create_manual_brew(db, body, space_id=space_id)
        store.bump()
        if reviewer and reviewer.enabled and (not isinstance(body, dict) or body.get("analyze", True)):
            try:
                reviewer.schedule(brew_id, auto=True)
            except (PermissionError, RuntimeError, ValueError):
                pass
        if isinstance(body, dict) and (body.get("bean_id") or body.get("dose_g")):
            schedule_advisor(space_id=space_id)
        with closing(store.connect()) as db:
            detail = notebook.brew_detail(
                db, brew_id, compact=True, client_id=client_id,
                db_path=store.path, points_cache=store.points_cache, space_id=space_id,
            )
            detail["ai_enabled"] = ai_on
            detail["_versions"] = store.current_versions(db, space_id=space_id)
        return detail

    m = RE_BREW_DELETE.fullmatch(route)
    if m:
        spaces.require_owner(space_id, is_owner, "仅吧主可以删除冲煮记录")
        brew_id = int(m.group(1))
        with closing(store.connect()) as db:
            delete_manual_brew(db, store.path, brew_id, space_id=space_id)
        store.bump()
        schedule_advisor(space_id=space_id)
        with closing(store.connect()) as db:
            vers = store.current_versions(db, space_id=space_id)
        return {"ok": True, "id": brew_id, "_versions": vers}

    return None
