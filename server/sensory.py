"""Coffee flavor color-wheel taxonomy and 5D sensory radar aggregation."""
from collections import Counter
import hashlib
import json

RADAR_AXES = (
    ("aroma", "香气"),
    ("acidity", "酸质"),
    ("sweetness", "甜感"),
    ("body", "醇厚"),
    ("aftertaste", "余韵"),
)
RADAR_KEYS = tuple(k for k, _ in RADAR_AXES)
RADAR_LABEL_MAP = dict(RADAR_AXES)

FLAVOR_COLORS = (
    {"key": "yellow", "label": "黄 · 柑橘", "hex": "#E3B43E", "fruits": ("柠檬", "西柚", "青柠", "菠萝", "百香果", "白桃")},
    {"key": "orange", "label": "橙 · 核果", "hex": "#DF7A35", "fruits": ("甜橙", "柑橘", "杏桃", "水蜜桃", "芒果", "哈密瓜")},
    {"key": "red", "label": "红 · 浆果", "hex": "#C94646", "fruits": ("草莓", "树莓", "红樱桃", "蔓越莓", "红苹果", "石榴")},
    {"key": "purple", "label": "紫 · 熟果", "hex": "#7A4E94", "fruits": ("蓝莓", "黑莓", "黑加仑", "葡萄", "李子", "紫罗兰")},
    {"key": "green", "label": "绿 · 花茶", "hex": "#6F9A66", "fruits": ("茉莉花", "白花", "绿茶", "白茶", "佛手柑", "青苹果")},
    {"key": "brown", "label": "棕 · 焦糖", "hex": "#7B4E34", "fruits": ("蜂蜜", "焦糖", "黑巧克力", "烤坚果", "红糖", "烤杏仁")},
)
COLOR_KEYS = frozenset(c["key"] for c in FLAVOR_COLORS)
COLOR_LABEL_MAP = {c["key"]: c["label"] for c in FLAVOR_COLORS}


def initialize(db) -> None:
    cols = {r[1] for r in db.execute("PRAGMA table_info(brew_comments)")}
    if "sensory_json" not in cols:
        db.execute("ALTER TABLE brew_comments ADD COLUMN sensory_json TEXT NOT NULL DEFAULT ''")


def clean_sensory(raw) -> dict | None:
    """Validate and normalize a sensory tasting object (5D radar + flavor colors + fruit notes)."""
    if raw is None or raw == "":
        return None
    if not isinstance(raw, dict):
        raise ValueError("感官品鉴格式不正确")

    radar: dict[str, int] = {}
    raw_radar = raw.get("radar")
    if raw_radar is not None:
        if not isinstance(raw_radar, dict):
            raise ValueError("五维评分格式不正确")
        for k in RADAR_KEYS:
            v = raw_radar.get(k)
            if v is None or v == "":
                continue
            if isinstance(v, bool) or not isinstance(v, (int, float)):
                raise ValueError("五维评分需为 1 到 5 的整数")
            iv = int(round(float(v)))
            if not 1 <= iv <= 5:
                raise ValueError("五维评分需在 1 到 5 之间")
            radar[k] = iv

    colors: list[str] = []
    raw_colors = raw.get("colors")
    if raw_colors is not None:
        if not isinstance(raw_colors, list):
            raise ValueError("风味色块格式不正确")
        for c in raw_colors:
            if not isinstance(c, str):
                continue
            ck = c.strip().lower()
            if ck in COLOR_KEYS and ck not in colors:
                colors.append(ck)
                if len(colors) >= 6:
                    break

    notes: list[str] = []
    raw_notes = raw.get("notes")
    if raw_notes is not None:
        if not isinstance(raw_notes, list):
            raise ValueError("风味词格式不正确")
        for item in raw_notes:
            if not isinstance(item, str):
                continue
            txt = item.strip()
            if 0 < len(txt) <= 12 and txt not in notes:
                notes.append(txt)
                if len(notes) >= 8:
                    break

    if not radar and not colors and not notes:
        return None
    out: dict = {}
    if radar:
        out["radar"] = radar
    if colors:
        out["colors"] = colors
    if notes:
        out["notes"] = notes
    return out


def serialize_sensory(cleaned: dict | None) -> str:
    return json.dumps(cleaned, ensure_ascii=False, separators=(",", ":")) if cleaned else ""


def parse_sensory(raw_str: str | None) -> dict | None:
    if not raw_str:
        return None
    try:
        obj = json.loads(raw_str)
    except (TypeError, ValueError):
        return None
    if not isinstance(obj, dict):
        return None
    try:
        return clean_sensory(obj)
    except ValueError:
        return None


def _person_identity(author: str | None, client_id: str | None, fallback_id, anon_seq: dict[str, int]) -> tuple[str, str]:
    name = (author or "").strip()
    if name:
        return f"name:{name.lower()}", name
    cid = (client_id or "").strip()
    if cid:
        key = f"cid:{cid}"
        if key not in anon_seq:
            anon_seq[key] = len(anon_seq) + 1
        return key, f"咖友 {anon_seq[key]}"
    key = f"anon:{fallback_id}"
    if key not in anon_seq:
        anon_seq[key] = len(anon_seq) + 1
    return key, f"咖友 {anon_seq[key]}"


def format_radar_layer_key(pkey: str) -> str:
    if pkey.startswith("cid:"):
        return f"cid:{hashlib.sha1(pkey.encode('utf-8')).hexdigest()[:10]}"
    return pkey


def person_layer_key(author: str | None, client_id: str | None, fallback_id) -> str:
    pkey, _ = _person_identity(author, client_id, fallback_id, {})
    return format_radar_layer_key(pkey)


def aggregate_sensory(entries: list[dict]) -> dict | None:
    """Aggregate multiple sensory records into a 5D radar summary + per-person overlay layers."""
    valid = [e for e in entries if isinstance(e, dict) and (e.get("radar") or e.get("colors") or e.get("notes"))]
    if not valid:
        return None
    axis_sums = {k: 0.0 for k in RADAR_KEYS}
    axis_cnts = {k: 0 for k in RADAR_KEYS}
    radar_count = 0
    color_counts: Counter[str] = Counter()
    note_counts: Counter[str] = Counter()

    # Per-person radar buckets (for multi-person overlaid radar polygons)
    person_order: list[str] = []
    person_buckets: dict[str, dict] = {}
    anon_seq: dict[str, int] = {}

    for idx, e in enumerate(valid):
        r = e.get("radar")
        has_r = isinstance(r, dict) and any(k in r and isinstance(r[k], (int, float)) for k in RADAR_KEYS)
        e_colors = [ck for ck in (e.get("colors") or []) if ck in COLOR_KEYS]
        e_notes = [nt.strip() for nt in (e.get("notes") or []) if isinstance(nt, str) and nt.strip()]
        if has_r:
            radar_count += 1
            for k in RADAR_KEYS:
                if k in r and isinstance(r[k], (int, float)):
                    axis_sums[k] += float(r[k])
                    axis_cnts[k] += 1
            pkey, plabel = _person_identity(
                e.get("_author") if "_author" in e else e.get("author"),
                e.get("_client_id") if "_client_id" in e else e.get("client_id"),
                e.get("_id", idx),
                anon_seq,
            )
            bucket = person_buckets.get(pkey)
            if bucket is None:
                person_order.append(pkey)
                bucket = {
                    "label": plabel,
                    "count": 0,
                    "sums": {k: 0.0 for k in RADAR_KEYS},
                    "cnts": {k: 0 for k in RADAR_KEYS},
                    "colors": Counter(),
                    "notes": Counter(),
                    "brew": None,
                }
                person_buckets[pkey] = bucket
            else:
                if plabel and not plabel.startswith("咖友 "):
                    bucket["label"] = plabel
            bucket["count"] += 1
            if isinstance(e.get("_brew"), dict) and e["_brew"].get("id"):
                bucket["brew"] = e["_brew"]
            for k in RADAR_KEYS:
                if k in r and isinstance(r[k], (int, float)):
                    bucket["sums"][k] += float(r[k])
                    bucket["cnts"][k] += 1
            for ck in e_colors:
                bucket["colors"][ck] += 1
            for nt in e_notes:
                bucket["notes"][nt] += 1
        for ck in e_colors:
            color_counts[ck] += 1
        for nt in e_notes:
            note_counts[nt] += 1

    radar_avg = {
        k: (round(axis_sums[k] / axis_cnts[k], 1) if axis_cnts[k] > 0 else None)
        for k in RADAR_KEYS
    }
    has_radar = any(v is not None for v in radar_avg.values())

    layers: list[dict] = []
    for pkey in person_order[-10:]:
        b = person_buckets[pkey]
        pradar = {
            k: (round(b["sums"][k] / b["cnts"][k], 1) if b["cnts"][k] > 0 else None)
            for k in RADAR_KEYS
        }
        if not any(v is not None for v in pradar.values()):
            continue
        top_color = b["colors"].most_common(1)[0][0] if b["colors"] else ""
        top_notes = [n for n, _ in b["notes"].most_common(3)]
        layer_obj = {
            "radar_layer_key": format_radar_layer_key(pkey),
            "label": b["label"],
            "count": b["count"],
            "color_key": top_color,
            "radar": pradar,
            "notes": top_notes,
        }
        if b.get("brew"):
            layer_obj["brew"] = b["brew"]
        layers.append(layer_obj)

    return {
        "count": len(valid),
        "radar_count": radar_count,
        "radar": radar_avg if has_radar else None,
        "layers": layers,
        "colors": [{"key": k, "count": n} for k, n in color_counts.most_common(4)],
        "notes": [{"name": k, "count": n} for k, n in note_counts.most_common(6)],
    }


def aggregate_comments(comments: list[dict]) -> dict | None:
    entries: list[dict] = []
    for idx, c in enumerate(comments):
        if isinstance(c, dict) and isinstance(c.get("sensory"), dict):
            entries.append({
                **c["sensory"],
                "_author": c.get("author") or "",
                "_id": c.get("id", idx),
            })
    return aggregate_sensory(entries)


def bean_sensory_map(db, bean_id: int | None = None, *, space_id: int | None = None) -> dict[int, dict]:
    """Aggregate sensory profiles across all brews belonging to each bean."""
    if bean_id is not None:
        cond, params = "b.bean_id=?", (int(bean_id),)
    elif space_id is not None:
        cond, params = "b.bean_id IS NOT NULL AND b.space_id=?", (int(space_id),)
    else:
        cond, params = "b.bean_id IS NOT NULL", ()
    by_bean: dict[int, list[dict]] = {}
    rows = db.execute(
        f"SELECT b.bean_id, b.id AS brew_id, b.started_ms, b.dose_g, b.final_cg, b.temp_c, b.duration_ms, b.grind_eval, "
        f"c.id, c.author, c.client_id, c.sensory_json FROM brew_comments c "
        f"JOIN brews b ON b.id = c.brew_id "
        f"WHERE {cond} AND c.sensory_json != '' ORDER BY c.id ASC",
        params,
    )
    for r in rows:
        parsed = parse_sensory(r["sensory_json"])
        if parsed:
            water_g = round(float(r["final_cg"]) / 100.0, 1) if (r["final_cg"] is not None and r["final_cg"] > 0) else None
            dose_g = float(r["dose_g"]) if (r["dose_g"] is not None and r["dose_g"] > 0) else None
            ratio = round(water_g / dose_g, 1) if (water_g and dose_g) else None
            brew_meta = {
                "id": int(r["brew_id"]),
                "started_ms": int(r["started_ms"] or 0),
                "dose_g": dose_g,
                "water_g": water_g,
                "ratio": ratio,
                "temp_c": r["temp_c"],
                "duration_s": int(round(float(r["duration_ms"]) / 1000.0)) if r["duration_ms"] else None,
                "grind_eval": (r["grind_eval"] or "").strip(),
            }
            by_bean.setdefault(int(r["bean_id"]), []).append({
                **parsed,
                "_id": r["id"],
                "_author": r["author"] or "",
                "_client_id": r["client_id"] or "",
                "_brew": brew_meta,
            })
    out: dict[int, dict] = {}
    for bid, entries in by_bean.items():
        agg = aggregate_sensory(entries)
        if agg:
            out[bid] = agg
    return out


def format_for_coach(s: dict | None) -> str:
    """Summarize a sensory entry in concise Chinese for Leon's coaching prompt."""
    if not isinstance(s, dict):
        return ""
    parts: list[str] = []
    cols = [COLOR_LABEL_MAP.get(k, k) for k in (s.get("colors") or []) if k in COLOR_LABEL_MAP]
    if cols:
        parts.append("风味色:" + "/".join(cols))
    notes = s.get("notes") or []
    if notes:
        parts.append("感知风味:" + "、".join(notes))
    radar = s.get("radar") or {}
    if radar:
        scores = [f"{RADAR_LABEL_MAP[k]}{radar[k]}/5" for k in RADAR_KEYS if k in radar]
        if scores:
            parts.append("五维:" + " ".join(scores))
    return "；".join(parts)
