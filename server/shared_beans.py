"""Cross-bar shared bean hub: link identical coffee beans across personal bars,
aggregate multi-bar 5D sensory radars & brew parameter comparisons, and clone beans in one tap."""
import json
import re
import secrets
import shutil
import time
from pathlib import Path

from server import ai_review, beans, cache_media, notebook, sensory

SHARED_CODE_RE = re.compile(r"^[a-z0-9]{6,16}\Z")
_NORM_STRIP_RE = re.compile(r"[\s·•\-_/|｜,，、。()（）\[\]【】'\"`]+")
_TASTE_LABELS = {
    "balanced_sweet": "均衡甜",
    "too_sour": "偏酸",
    "too_bitter": "偏苦",
    "astringent": "发涩",
    "weak": "偏淡",
    "over_strong": "偏浓",
    "clean": "干净",
    "muted": "发闷",
}


def _norm_part(raw: str) -> str:
    return _NORM_STRIP_RE.sub("", str(raw or "").strip().lower())


def norm_bean_key(name: str, roaster: str = "") -> str:
    n = _norm_part(name)
    if not n or n == "正在识别豆卡":
        return ""
    r = _norm_part(roaster)
    return f"{r}:{n}" if r else n


def _row_matches_target(row, target_code: str, target_norm: str, target_name_only: str, target_roaster: str = "") -> bool:
    rc = (row["shared_code"] or "").strip().lower()
    if target_code and rc == target_code:
        return True
    row_roaster = _norm_part(row["roaster"])
    tgt_roaster = _norm_part(target_roaster)
    if not tgt_roaster and ":" in (target_norm or ""):
        tgt_roaster = target_norm.split(":", 1)[0]
    # Never merge two beans that explicitly specify different roasters
    if row_roaster and tgt_roaster and row_roaster != tgt_roaster:
        return False
    rn_full = norm_bean_key(row["name"], row["roaster"])
    rn_name = norm_bean_key(row["name"], "")
    if target_norm and len(target_norm) >= 3 and rn_full == target_norm:
        return True
    if target_name_only and len(target_name_only) >= 4 and rn_name == target_name_only:
        return True
    return False


def ensure_shared_code(db, bean_id: int, *, space_id: int) -> str:
    row = db.execute("SELECT * FROM beans WHERE id=? AND space_id=?", (int(bean_id), int(space_id))).fetchone()
    if not row:
        raise LookupError("bean not found")
    existing = (row["shared_code"] or "").strip().lower()
    if existing and SHARED_CODE_RE.fullmatch(existing):
        return existing

    # Reuse an existing shared_code if another space already shared the same bean.
    n_full = norm_bean_key(row["name"], row["roaster"])
    n_name = norm_bean_key(row["name"], "")
    all_rows = db.execute("SELECT id, name, roaster, shared_code FROM beans").fetchall()
    code = ""
    matching_empty_ids: list[int] = [int(row["id"])]
    for other in all_rows:
        if int(other["id"]) == int(row["id"]):
            continue
        if _row_matches_target(other, "", n_full, n_name, target_roaster=row["roaster"]):
            oc = (other["shared_code"] or "").strip().lower()
            if oc and SHARED_CODE_RE.fullmatch(oc) and not code:
                code = oc
            elif not oc:
                matching_empty_ids.append(int(other["id"]))

    if not code:
        for _ in range(8):
            cand = secrets.token_hex(4)
            if not db.execute("SELECT 1 FROM beans WHERE shared_code=?", (cand,)).fetchone():
                code = cand
                break
        if not code:
            code = secrets.token_hex(5)

    with db:
        for bid in matching_empty_ids:
            db.execute("UPDATE beans SET shared_code=? WHERE id=? AND shared_code=''", (code, bid))
    return code


def shared_stats_map(db, local_rows: list) -> dict[int, dict]:
    """Compute cheap cross-bar bar/brew/tasting counts for each bean in local_rows."""
    if not local_rows:
        return {}
    all_beans = db.execute("SELECT id, space_id, name, roaster, shared_code FROM beans").fetchall()
    brew_counts = {
        int(r["bean_id"]): int(r["cnt"])
        for r in db.execute(
            "SELECT bean_id, count(*) AS cnt FROM brews "
            "WHERE bean_id IS NOT NULL AND duration_ms >= 15000 AND final_cg > 0 GROUP BY bean_id"
        ).fetchall()
    }
    tasting_counts = {
        int(r["bean_id"]): int(r["cnt"])
        for r in db.execute(
            "SELECT b.bean_id, count(*) AS cnt FROM brew_comments c "
            "JOIN brews b ON b.id = c.brew_id "
            "WHERE b.bean_id IS NOT NULL AND c.sensory_json != '' GROUP BY b.bean_id"
        ).fetchall()
    }

    out: dict[int, dict] = {}
    for row in local_rows:
        code = (row["shared_code"] or "").strip().lower()
        n_full = norm_bean_key(row["name"], row["roaster"])
        n_name = norm_bean_key(row["name"], "")
        matched_spaces: set[int] = set()
        total_brews = 0
        total_tastings = 0
        found_code = code
        for b in all_beans:
            if int(b["id"]) == int(row["id"]) or _row_matches_target(b, code, n_full, n_name, target_roaster=row["roaster"]):
                matched_spaces.add(int(b["space_id"] or 0))
                bid = int(b["id"])
                total_brews += brew_counts.get(bid, 0)
                total_tastings += tasting_counts.get(bid, 0)
                if not found_code and b["shared_code"]:
                    found_code = str(b["shared_code"]).strip().lower()
        out[int(row["id"])] = {
            "shared_code": found_code,
            "bar_count": len(matched_spaces),
            "brew_count": total_brews,
            "tasting_count": total_tastings,
        }
    return out


def _pick_canonical(rows: list):
    def score(r):
        return (
            1 if (r["art_ext"] or "") else 0,
            1 if (r["image_ext"] or "") else 0,
            1 if (r["recipe_json"] or "").strip() not in ("", "{}") else 0,
            sum(1 for k in ("roaster", "origin", "variety", "process", "roast_level", "roast_date", "notes") if r[k]),
            -int(r["id"]),
        )
    return max(rows, key=score)


def _find_group_rows(db, *, shared_code: str | None = None, bean_id: int | None = None, space_id: int | None = None):
    target = None
    code = ""
    if shared_code:
        code = str(shared_code).strip().lower()
        if not SHARED_CODE_RE.fullmatch(code):
            raise LookupError("shared bean not found")
        target = db.execute("SELECT * FROM beans WHERE shared_code=? ORDER BY id ASC LIMIT 1", (code,)).fetchone()
    elif bean_id is not None:
        if space_id is None:
            target = db.execute("SELECT * FROM beans WHERE id=?", (int(bean_id),)).fetchone()
        else:
            target = db.execute("SELECT * FROM beans WHERE id=? AND space_id=?", (int(bean_id), int(space_id))).fetchone()
        if target:
            code = (target["shared_code"] or "").strip().lower()
    if not target:
        raise LookupError("shared bean not found")

    n_full = norm_bean_key(target["name"], target["roaster"])
    n_name = norm_bean_key(target["name"], "")
    all_rows = db.execute("SELECT * FROM beans ORDER BY id ASC").fetchall()
    matched = [r for r in all_rows if int(r["id"]) == int(target["id"]) or _row_matches_target(r, code, n_full, n_name, target_roaster=target["roaster"])]
    if not code:
        for r in matched:
            if r["shared_code"]:
                code = str(r["shared_code"]).strip().lower()
                break
    return matched, code


def resolve_shared_media(db, db_path: str, shared_code: str, kind: str) -> tuple[Path, str]:
    matched, _ = _find_group_rows(db, shared_code=shared_code)
    ext_col = "art_ext" if kind == "art" else "image_ext"
    for r in sorted(matched, key=lambda x: (1 if x[ext_col] else 0, -int(x["id"])), reverse=True):
        ext = (r[ext_col] or "").strip()
        if not ext:
            continue
        base_dir = Path(db_path).parent / "beans"
        fname = f"bean-{int(r['id'])}-art.{ext}" if kind == "art" else f"bean-{int(r['id'])}.{ext}"
        p = base_dir / fname
        if p.is_file():
            return p, ext
    raise LookupError("media not found")


def _extract_recipe_curve_and_stages(db, b, points_cache=None) -> tuple[list[list[float]], list[dict]]:
    """Load brew points via notebook cache and extract <=24-point curve + pour stages."""
    bid = int(b["id"])
    dur_ms = int(b["duration_ms"] or 0)
    final_cg = int(b["final_cg"] or 0)
    b_meta = {
        "duration_ms": dur_ms,
        "final_cg": final_cg,
        "trimmed": int(b["trimmed"] or 0) if "trimmed" in b.keys() else 0,
        "status": (b["status"] or "done") if "status" in b.keys() else "done",
    }
    mjson = (b["manual_points_json"] or "") if "manual_points_json" in b.keys() else ""
    packed = notebook._load_brew_points(db, bid, b_meta, True, points_cache=points_cache, manual_json=mjson)
    if not packed:
        return [], []
    pts = []
    for p in packed:
        if isinstance(p, (list, tuple)) and len(p) >= 2:
            pts.append({"t": p[0], "w": p[1], "f": p[2] if len(p) > 2 else 0})
        elif isinstance(p, dict) and "t" in p and "w" in p:
            pts.append({"t": p["t"], "w": p["w"], "f": p.get("f", 0)})
    if len(pts) < 2:
        return [], []

    feats = ai_review.extract_pour_features(pts, {"duration_ms": dur_ms, "final_cg": final_cg})
    raw_traj = feats.get("trajectory") or []
    raw_curve = [[p["t_s"], p["w_g"]] for p in raw_traj]
    if len(raw_curve) > 24:
        m = len(raw_curve)
        idxs = [round(i * (m - 1) / 23) for i in range(24)]
        curve = [raw_curve[i] for i in idxs]
    else:
        curve = raw_curve

    phases = feats.get("phases") or []
    dur_s = round(dur_ms / 1000.0, 1)
    pour_stages = []
    for idx, ph in enumerate(phases):
        hold_end = phases[idx + 1]["start_s"] if idx + 1 < len(phases) else max(ph["end_s"], dur_s)
        pour_stages.append({
            "label": "闷蒸" if idx == 0 else f"第{idx + 1}段",
            "start_s": ph["start_s"],
            "pour_end_s": ph["end_s"],
            "hold_end_s": round(float(hold_end), 1),
            "target_g": ph["end_g"],
            "added_g": ph["added_g"],
            "flow_gps": ph["avg_flow_gps"],
        })
    return curve, pour_stages


def get_shared_bean_hub(
    db,
    db_path: str,
    *,
    shared_code: str | None = None,
    bean_id: int | None = None,
    space_id: int = 0,
    client_id: str = "",
    user_id: int = 0,
    points_cache=None,
) -> dict:
    """Return canonical bean info + cross-bar overlaid 5D sensory radar + recipe comparison list."""
    matched, code = _find_group_rows(db, shared_code=shared_code, bean_id=bean_id, space_id=space_id if bean_id is not None else None)
    canonical = _pick_canonical(matched)
    if not code:
        code = ensure_shared_code(db, int(canonical["id"]), space_id=int(canonical["space_id"] or 0))

    bean_ids = [int(r["id"]) for r in matched]
    space_ids = sorted({int(r["space_id"] or 0) for r in matched})
    my_local = next((r for r in matched if int(r["space_id"] or 0) == int(space_id)), None)

    sp_map = {
        int(s["id"]): {"slug": s["slug"], "title": s["title"]}
        for s in db.execute(
            f"SELECT id, slug, title FROM spaces WHERE id IN ({','.join('?' for _ in space_ids)})",
            space_ids,
        ).fetchall()
    }

    placeholders = ",".join("?" for _ in bean_ids)
    brew_rows = db.execute(
        f"SELECT b.id, b.space_id, b.bean_id, b.started_ms, b.duration_ms, b.final_cg, b.dose_g, b.temp_c, "
        f"b.grind_eval, b.notes, b.liked, b.source, b.trimmed, b.status, b.manual_points_json, "
        f"r.summary AS rev_summary, r.coaching_json AS rev_coaching, r.triage_json AS rev_triage "
        f"FROM brews b LEFT JOIN brew_reviews r ON r.brew_id = b.id "
        f"WHERE b.bean_id IN ({placeholders}) AND b.duration_ms >= 15000 AND b.final_cg > 0 "
        f"ORDER BY b.liked DESC, b.started_ms DESC LIMIT 40",
        bean_ids,
    ).fetchall()

    brew_ids = [int(b["id"]) for b in brew_rows]
    comments_by_brew: dict[int, list] = {}
    brew_radar_key: dict[int, str] = {}
    sensory_entries: list[dict] = []
    viewer_has_tasted = False

    if brew_ids:
        bph = ",".join("?" for _ in brew_ids)
        c_rows = db.execute(
            f"SELECT id, brew_id, author, client_id, user_id, taste_tag, content, sensory_json "
            f"FROM brew_comments WHERE brew_id IN ({bph}) ORDER BY id ASC",
            brew_ids,
        ).fetchall()
        brew_lookup = {int(b["id"]): b for b in brew_rows}
        for c in c_rows:
            bid = int(c["brew_id"])
            comments_by_brew.setdefault(bid, []).append(c)
            s_obj = sensory.parse_sensory(c["sensory_json"])
            if s_obj:
                c_uid = int(c["user_id"] or 0) if "user_id" in c.keys() else 0
                if (client_id and c["client_id"] and c["client_id"] == client_id) or (user_id and c_uid and c_uid == int(user_id)):
                    viewer_has_tasted = True
                brow = brew_lookup.get(bid)
                sp_title = sp_map.get(int(brow["space_id"] or 0), {}).get("title", "分杯") if brow else "分杯"
                author = (c["author"] or "").strip() or sp_title
                water_g = round(float(brow["final_cg"]) / 100.0, 1) if (brow and brow["final_cg"]) else None
                dose_g = float(brow["dose_g"]) if (brow and brow["dose_g"]) else None
                ratio = round(water_g / dose_g, 1) if (water_g and dose_g and dose_g > 0) else None
                if s_obj.get("radar"):
                    brew_radar_key[bid] = sensory.person_layer_key(author, c["client_id"] or "", int(c["id"]))
                sensory_entries.append({
                    **s_obj,
                    "_author": author,
                    "_client_id": c["client_id"] or "",
                    "_id": int(c["id"]),
                    "_brew": {
                        "id": bid if (brow and int(brow["space_id"] or 0) == int(space_id)) else None,
                        "bar_title": sp_title,
                        "dose_g": dose_g,
                        "water_g": water_g,
                        "ratio": ratio,
                        "temp_c": float(brow["temp_c"]) if (brow and brow["temp_c"] is not None) else None,
                        "duration_s": round(int(brow["duration_ms"] or 0) / 1000) if brow else None,
                        "grind_eval": (brow["grind_eval"] or "") if brow else "",
                    },
                })

    sensory_summary = sensory.aggregate_sensory(sensory_entries) if sensory_entries else None
    valid_layer_keys = {
        layer["radar_layer_key"]
        for layer in (sensory_summary or {}).get("layers", [])
        if layer.get("radar_layer_key")
    }

    recipes = []
    for b in brew_rows[:12]:
        bid = int(b["id"])
        bsid = int(b["space_id"] or 0)
        sp_info = sp_map.get(bsid, {"slug": "main", "title": "分杯"})
        water_g = round(float(b["final_cg"]) / 100.0, 1) if b["final_cg"] else None
        dose_g = float(b["dose_g"]) if b["dose_g"] else None
        ratio = round(water_g / dose_g, 1) if (water_g and dose_g and dose_g > 0) else None
        c_list = comments_by_brew.get(bid, [])
        taste_labels = []
        tasting_notes = []
        for c in c_list:
            tl = _TASTE_LABELS.get(c["taste_tag"] or "", "")
            if tl and tl not in taste_labels:
                taste_labels.append(tl)
            s_obj = sensory.parse_sensory(c["sensory_json"])
            if s_obj and s_obj.get("notes"):
                for nt in s_obj["notes"]:
                    if nt not in tasting_notes and len(tasting_notes) < 4:
                        tasting_notes.append(nt)
        triage = {}
        try:
            tr = json.loads(b["rev_triage"] or "{}")
            if isinstance(tr, dict):
                for k in ("bloom_score", "flow_stability", "finish_cleanliness"):
                    if isinstance(tr.get(k), (int, float)):
                        triage[k] = tr[k]
        except ValueError:
            pass
        tendency = ""
        try:
            cj = json.loads(b["rev_coaching"] or "{}")
            if isinstance(cj, dict):
                tendency = str(cj.get("extraction_tendency") or "").strip()
        except ValueError:
            pass

        curve, pour_stages = _extract_recipe_curve_and_stages(db, b, points_cache=points_cache)
        r_layer_key = brew_radar_key.get(bid)
        if r_layer_key not in valid_layer_keys:
            fallback_key = sensory.person_layer_key(sp_info["title"], "", bid)
            r_layer_key = fallback_key if fallback_key in valid_layer_keys else None

        recipes.append({
            "brew_id": bid if bsid == int(space_id) else None,
            "bar_title": sp_info["title"],
            "bar_slug": sp_info["slug"] if (bsid == 0 or bsid == int(space_id)) else "",
            "is_current_space": bsid == int(space_id),
            "started_ms": int(b["started_ms"]),
            "dose_g": dose_g,
            "water_g": water_g,
            "ratio": ratio,
            "temp_c": float(b["temp_c"]) if b["temp_c"] is not None else None,
            "duration_s": round(int(b["duration_ms"] or 0) / 1000),
            "grind_eval": b["grind_eval"] or "",
            "liked": bool(b["liked"]),
            "taste_labels": taste_labels[:3],
            "tasting_notes": tasting_notes,
            "triage": triage,
            "tendency": tendency,
            "summary": (b["rev_summary"] or "")[:120],
            "curve": curve,
            "pour_stages": pour_stages,
            "radar_layer_key": r_layer_key,
        })

    try:
        canon_recipe = json.loads(canonical["recipe_json"] or "{}")
    except ValueError:
        canon_recipe = {}

    has_art = any(bool(r["art_ext"]) for r in matched)
    has_img = any(bool(r["image_ext"]) for r in matched)
    prefix = "../../" if int(space_id) > 0 else "./"
    art_url = f"{prefix}api/shared-bean/{code}/art?w=320" if has_art else None
    image_url = f"{prefix}api/shared-bean/{code}/image?w=320" if has_img else None

    return {
        "shared_code": code,
        "bean": {
            "name": canonical["name"],
            "roaster": canonical["roaster"],
            "origin": canonical["origin"],
            "variety": canonical["variety"],
            "process": canonical["process"],
            "roast_level": canonical["roast_level"],
            "roast_date": canonical["roast_date"],
            "notes": canonical["notes"],
            "weight_g": canonical["weight_g"],
            "recipe": canon_recipe if isinstance(canon_recipe, dict) and canon_recipe else None,
            "has_art": has_art,
            "has_image": has_img,
            "art_url": art_url,
            "image_url": image_url,
        },
        "stats": {
            "bar_count": len(space_ids),
            "brew_count": len(brew_rows),
            "tasting_count": len(sensory_entries),
            "bars": [sp_map[sid]["title"] for sid in space_ids if sid in sp_map][:8],
        },
        "sensory_summary": sensory_summary,
        "viewer_has_tasted": viewer_has_tasted,
        "recipes": recipes,
        "already_in_space": bool(my_local),
        "my_bean_id": int(my_local["id"]) if my_local else None,
    }


def import_shared_bean(db, db_path: str, shared_code: str, *, target_space_id: int) -> dict:
    """Clone a shared bean (metadata + recipe + card/art files) into target_space_id with zero extra AI cost."""
    sid = int(target_space_id)
    matched, code = _find_group_rows(db, shared_code=shared_code)
    existing_local = next((r for r in matched if int(r["space_id"] or 0) == sid), None)
    if existing_local:
        if not existing_local["shared_code"]:
            with db:
                db.execute("UPDATE beans SET shared_code=? WHERE id=?", (code, int(existing_local["id"])))
        bean_obj = beans.activate_bean(db, int(existing_local["id"]), db_path=db_path, space_id=sid)
        return {"bean": bean_obj, "already_existed": True, "shared_code": code}

    src = _pick_canonical(matched)
    now = time.time_ns() // 1_000_000
    base_dir = Path(db_path).parent / "beans"
    base_dir.mkdir(parents=True, exist_ok=True)

    # Pick source image & art files if present on any matched bean
    src_img_path, img_ext = None, ""
    for r in matched:
        if r["image_ext"]:
            p = base_dir / f"bean-{int(r['id'])}.{r['image_ext']}"
            if p.is_file():
                src_img_path, img_ext = p, str(r["image_ext"])
                break
    src_art_path, art_ext = None, ""
    for r in matched:
        if r["art_ext"]:
            p = base_dir / f"bean-{int(r['id'])}-art.{r['art_ext']}"
            if p.is_file():
                src_art_path, art_ext = p, str(r["art_ext"])
                break

    has_recipe = bool((src["recipe_json"] or "").strip() not in ("", "{}"))
    with db:
        db.execute("UPDATE beans SET active=0 WHERE space_id=? AND active=1", (sid,))
        new_id = db.execute(
            """INSERT INTO beans(
                name, roaster, origin, variety, process, roast_level, roast_date, notes, weight_g,
                recipe_json, recipe_note, image_ext, art_ext, art_status, art_summary, show_art,
                ai_status, freshness_stage, active, created_ms, updated_ms, space_id, shared_code
            ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)""",
            (
                src["name"], src["roaster"], src["origin"], src["variety"], src["process"],
                src["roast_level"], src["roast_date"], src["notes"], src["weight_g"],
                src["recipe_json"] or "", src["recipe_note"] or "",
                img_ext, art_ext, "ready" if art_ext else "idle", src["art_summary"] or "",
                1 if art_ext else 0,
                "ready" if has_recipe else "idle",
                src["freshness_stage"] or "",
                1, now, now, sid, code,
            ),
        ).lastrowid

    if src_img_path and img_ext:
        dst_img = base_dir / f"bean-{int(new_id)}.{img_ext}"
        shutil.copy2(src_img_path, dst_img)
        cache_media.DEFAULT_MEDIA_CACHE.invalidate_file(dst_img)
    if src_art_path and art_ext:
        dst_art = base_dir / f"bean-{int(new_id)}-art.{art_ext}"
        shutil.copy2(src_art_path, dst_art)
        cache_media.DEFAULT_MEDIA_CACHE.invalidate_file(dst_art)

    bean_obj = beans.get_bean(db, int(new_id), db_path=db_path, space_id=sid)
    return {"bean": bean_obj, "already_existed": False, "shared_code": code}


def list_featured_beans(db, *, limit: int = 4) -> list[dict]:
    """Return active/recent public main-bar beans with stable shared_codes for empty personal bars."""
    lim = max(1, min(8, int(limit or 4)))
    rows = db.execute(
        """SELECT id, name, origin, process, notes, image_ext, art_ext, updated_ms, shared_code
           FROM beans
           WHERE space_id=0 AND TRIM(name) != '' AND name != '正在识别豆卡'
           ORDER BY active DESC, created_ms DESC, id DESC
           LIMIT ?""",
        (lim,),
    ).fetchall()
    out: list[dict] = []
    for r in rows:
        code = ensure_shared_code(db, int(r["id"]), space_id=0)
        v = int(r["updated_ms"] or 0)
        qs = f"?v={v}" if v else ""
        has_art = bool(r["art_ext"])
        has_img = bool(r["image_ext"])
        out.append({
            "shared_code": code,
            "name": r["name"],
            "origin": r["origin"] or "",
            "process": r["process"] or "",
            "notes": r["notes"] or "",
            "has_art": has_art,
            "has_image": has_img,
            "art_url": f"./api/shared-bean/{code}/art{qs}" if has_art else None,
            "image_url": f"./api/shared-bean/{code}/image{qs}" if has_img else None,
        })
    return out
