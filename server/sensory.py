"""Coffee flavor color-wheel taxonomy and 5D sensory radar aggregation."""
from collections import Counter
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


def aggregate_sensory(entries: list[dict]) -> dict | None:
    """Aggregate multiple sensory records into a 5D radar summary + top colors & notes."""
    valid = [e for e in entries if isinstance(e, dict) and (e.get("radar") or e.get("colors") or e.get("notes"))]
    if not valid:
        return None
    axis_sums = {k: 0.0 for k in RADAR_KEYS}
    axis_cnts = {k: 0 for k in RADAR_KEYS}
    radar_count = 0
    color_counts: Counter[str] = Counter()
    note_counts: Counter[str] = Counter()
    for e in valid:
        r = e.get("radar")
        if isinstance(r, dict) and any(k in r for k in RADAR_KEYS):
            radar_count += 1
            for k in RADAR_KEYS:
                if k in r and isinstance(r[k], (int, float)):
                    axis_sums[k] += float(r[k])
                    axis_cnts[k] += 1
        for ck in (e.get("colors") or []):
            if ck in COLOR_KEYS:
                color_counts[ck] += 1
        for nt in (e.get("notes") or []):
            if isinstance(nt, str) and nt.strip():
                note_counts[nt.strip()] += 1
    radar_avg = {
        k: (round(axis_sums[k] / axis_cnts[k], 1) if axis_cnts[k] > 0 else None)
        for k in RADAR_KEYS
    }
    has_radar = any(v is not None for v in radar_avg.values())
    return {
        "count": len(valid),
        "radar_count": radar_count,
        "radar": radar_avg if has_radar else None,
        "colors": [{"key": k, "count": n} for k, n in color_counts.most_common(4)],
        "notes": [{"name": k, "count": n} for k, n in note_counts.most_common(6)],
    }


def aggregate_comments(comments: list[dict]) -> dict | None:
    return aggregate_sensory([c["sensory"] for c in comments if isinstance(c, dict) and c.get("sensory")])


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
        f"SELECT b.bean_id, c.sensory_json FROM brew_comments c "
        f"JOIN brews b ON b.id = c.brew_id "
        f"WHERE {cond} AND c.sensory_json != '' ORDER BY c.id ASC",
        params,
    )
    for r in rows:
        parsed = parse_sensory(r["sensory_json"])
        if parsed:
            by_bean.setdefault(int(r["bean_id"]), []).append(parsed)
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
