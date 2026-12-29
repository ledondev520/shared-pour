"""Coffee bean library, compressed card photo storage, and OpenAI vision card analysis."""
import base64
import io
import json
import logging
import os
import re
import threading
import time
import urllib.error
from contextlib import closing
from datetime import date
from pathlib import Path

from server import cache_media, decisions, sensory, spaces, usage_ledger
from server.ai_review import (
    DEFAULT_ENDPOINT,
    DEFAULT_SOL_MODEL,
    MAX_RUNS_PER_DAY,
    STALE_PENDING_MS,
    _today_cn,
)

MAX_IMAGE_BYTES = 1_000_000
DATA_URL_RE = re.compile(r"^data:image/(jpeg|jpg|png|webp);base64,([A-Za-z0-9+/=\s]+)\Z", re.I)
RE_BEAN_ID = re.compile(r"/api/beans/([1-9][0-9]*)\Z")
RE_BEAN_ACTIVATE = re.compile(r"/api/beans/([1-9][0-9]*)/activate\Z")
RE_BEAN_ANALYZE = re.compile(r"/api/beans/([1-9][0-9]*)/analyze\Z")
RE_BEAN_ILLUSTRATE = re.compile(r"/api/beans/([1-9][0-9]*)/illustrate\Z")
RE_BEAN_DELETE = re.compile(r"/api/beans/([1-9][0-9]*)/delete\Z")

BEAN_SYSTEM_PROMPT = """你是一位经验丰富的精品手冲咖啡师。用户会拍一张咖啡豆卡片、豆袋正面或背面信息图给你。
请先准确识别图片上的真实信息，再结合这支豆子的产区、处理法与烘焙度，给出一套新手也能直接照着冲的 V60 手冲起始配方。

硬性要求：
1. 图片里没写明的事实字段（烘焙商 roaster、产区 origin、品种 variety、烘焙日期 roast_date、净重 weight_g）必须返回空字符串 "" 或 0，绝不凭空编造。
烘焙日期也要检查豆名旁、袋封和标签边缘的喷码；明确标为烘焙日期的时间戳只取年月日，统一 YYYY-MM-DD。用途不明的日期留空。
2. 禁止使用任何 emoji。全中文简洁输出。
3. name：简洁好认的豆子名称（如「花神」「埃塞 耶加雪菲 沃卡」；若图里看不清，结合产区/处理法给一个清晰简称）。
4. roast_level：尽量归类为「极浅烘」「浅烘」「中浅烘」「中烘」「中深烘」「深烘」之一，未写明则根据常见烘焙风格留空。
5. flavor_notes：务必输出干净的风味词，用「 · 」连接 3-4 个简短词组（如「柑橘 · 茉莉花 · 白桃 · 蜂蜜」）。卡面印有风味词时直接提取；未印风味词时结合产区、品种、处理法与烘焙度直接给出典型风味词。严禁添加任何括号说明、前缀或免责解释（绝对不要写「风味预期：」「（推定）」「（豆卡未标注）」这类文字）。
6. weight_g：若图上标明了整袋净重（如 200g、227g、100g），返回对应克数数字；未标明返回 0。
7. recipe：给出可直接照着电子秤冲煮的 V60 起始配方：
   - dose_g：推荐粉量（整数或一位小数，通常 15）
   - water_g：推荐总水量（如 240）
   - ratio：水粉比字符串（如「1 : 16」）
   - temp_c：推荐水温（如「92°C」，浅烘偏高 92-94°C，中深烘偏低 86-89°C）
   - grind：粗细倾向（极简 4-8 字，如「常规中细」「略偏粗一点」，不要求记具体刻度）
   - target_time：目标总时长（如「2:15 - 2:35」）
   - steps：3 条具体分段注水步骤，必须写清起手时间、累计克数与水流速度。
   - tip：1 句针对这支豆子特性的避坑/提甜提醒（不超过 55 字）。"""

BEAN_SCHEMA = {
    "type": "object",
    "properties": {
        "name": {"type": "string"},
        "roaster": {"type": "string"},
        "origin": {"type": "string"},
        "variety": {"type": "string"},
        "process": {"type": "string"},
        "roast_level": {"type": "string"},
        "roast_date": {"type": "string"},
        "flavor_notes": {"type": "string"},
        "weight_g": {"type": "number"},
        "recipe": {
            "type": "object",
            "properties": {
                "dose_g": {"type": "number"},
                "water_g": {"type": "number"},
                "ratio": {"type": "string"},
                "temp_c": {"type": "string"},
                "grind": {"type": "string"},
                "target_time": {"type": "string"},
                "steps": {"type": "array", "items": {"type": "string"}},
                "tip": {"type": "string"},
            },
            "required": ["dose_g", "water_g", "ratio", "temp_c", "grind", "target_time", "steps", "tip"],
            "additionalProperties": False,
        },
    },
    "required": [
        "name", "roaster", "origin", "variety", "process",
        "roast_level", "roast_date", "flavor_notes", "weight_g", "recipe",
    ],
    "additionalProperties": False,
}


def decode_image_data(data_url: str) -> tuple[bytes, str]:
    """Validate base64 image data URL and verify magic bytes; returns (bytes, ext)."""
    if not isinstance(data_url, str) or len(data_url) > 1_500_000:
        raise ValueError("图片体积过大，请重新拍摄或选图")
    m = DATA_URL_RE.match(data_url.strip())
    if not m:
        raise ValueError("仅支持 JPG、PNG 或 WebP 图片")
    try:
        raw = base64.b64decode(m.group(2), validate=True)
    except Exception:
        raise ValueError("图片编码无效") from None
    if not 32 <= len(raw) <= MAX_IMAGE_BYTES:
        raise ValueError("图片大小需在 1 MB 以内")
    if raw[:3] == b"\xff\xd8\xff":
        return raw, "jpg"
    if raw[:8] == b"\x89PNG\r\n\x1a\n":
        return raw, "png"
    if raw[:4] == b"RIFF" and raw[8:12] == b"WEBP":
        return raw, "webp"
    raise ValueError("无法识别的图片格式")


def optimize_image_bytes(
    raw: bytes,
    ext: str,
    target_ext: str | None = None,
    max_side: int = 1024,
    quality: int = 82,
    min_bytes: int = 20_000,
) -> tuple[bytes, str]:
    """Shrink oversized images via Pillow while keeping small/synthetic inputs untouched."""
    if not raw or len(raw) <= min_bytes:
        return raw, ext
    out_ext = target_ext or ext
    if out_ext not in ("webp", "jpg"):
        return raw, ext
    try:
        from PIL import Image, ImageOps
        with Image.open(io.BytesIO(raw)) as img:
            img = ImageOps.exif_transpose(img)
            w, h = img.size
            if max(w, h) > max_side:
                scale = max_side / float(max(w, h))
                img = img.resize(
                    (max(1, round(w * scale)), max(1, round(h * scale))),
                    Image.Resampling.LANCZOS,
                )
            buf = io.BytesIO()
            if out_ext == "webp":
                if img.mode not in ("RGB", "RGBA"):
                    img = img.convert("RGB")
                img.save(buf, format="WEBP", quality=quality, method=4)
            else:
                if img.mode in ("RGBA", "LA", "P"):
                    bg = Image.new("RGB", img.size, (245, 242, 234))
                    rgba = img.convert("RGBA")
                    bg.paste(rgba, mask=rgba.split()[-1])
                    img = bg
                elif img.mode != "RGB":
                    img = img.convert("RGB")
                img.save(buf, format="JPEG", quality=quality, optimize=True, progressive=True)
            out = buf.getvalue()
            if 0 < len(out) < len(raw):
                return out, out_ext
    except Exception:
        pass
    return raw, ext


def image_dir(db_path: str) -> Path:
    d = Path(db_path).parent / "beans"
    d.mkdir(parents=True, exist_ok=True)
    return d


def image_file(db_path: str, bean_id: int, ext: str) -> Path:
    if ext not in ("jpg", "png", "webp"):
        raise LookupError("image not found")
    return image_dir(db_path) / f"bean-{int(bean_id)}.{ext}"


def save_image(db_path: str, bean_id: int, raw: bytes, ext: str) -> None:
    d = image_dir(db_path)
    for old_ext in ("jpg", "png", "webp"):
        old = d / f"bean-{int(bean_id)}.{old_ext}"
        if old_ext != ext and old.exists():
            old.unlink(missing_ok=True)
    target = d / f"bean-{int(bean_id)}.{ext}"
    tmp = d / f".bean-{int(bean_id)}.{ext}.tmp"
    tmp.write_bytes(raw)
    os.replace(tmp, target)
    cache_media.DEFAULT_MEDIA_CACHE.invalidate_file(target)


def remove_bean_media(db_path: str, bean_id: int) -> None:
    """Remove stored card photos and generated illustrations for a bean and invalidate cache."""
    if not db_path:
        return
    d = Path(db_path).parent / "beans"
    if not d.is_dir():
        return
    bid = int(bean_id)
    for suffix in ("", "-art"):
        for ext in ("jpg", "png", "webp"):
            p = d / f"bean-{bid}{suffix}.{ext}"
            p.unlink(missing_ok=True)
            cache_media.DEFAULT_MEDIA_CACHE.invalidate_file(p)


def resolve_image_path(db, db_path: str, bean_id: int, *, space_id: int | None = None) -> tuple[Path, str]:
    if space_id is None:
        row = db.execute("SELECT image_ext FROM beans WHERE id=?", (bean_id,)).fetchone()
    else:
        row = db.execute("SELECT image_ext FROM beans WHERE id=? AND space_id=?", (bean_id, int(space_id))).fetchone()
    if not row or not row["image_ext"]:
        raise LookupError("image not found")
    ext = row["image_ext"]
    path = image_file(db_path, bean_id, ext)
    if not path.is_file():
        raise LookupError("image not found")
    return path, ext


def read_image(db, db_path: str, bean_id: int) -> tuple[bytes, str]:
    path, ext = resolve_image_path(db, db_path, bean_id)
    mime = {"jpg": "image/jpeg", "png": "image/png", "webp": "image/webp"}[ext]
    return path.read_bytes(), mime


def public_bean(row, brew_count: int = 0, used_g: float = 0.0, db_path: str | None = None,
                sensory_summary: dict | None = None, shared_stats: dict | None = None) -> dict:
    d = dict(row)
    now = time.time_ns() // 1_000_000
    ai_status = d.get("ai_status") or "idle"
    ai_error = d.get("ai_error") or ""
    if ai_status == "pending" and now - int(d.get("updated_ms") or 0) > STALE_PENDING_MS:
        ai_status = "error"
        ai_error = ai_error or "识卡超时，请点重试"
    art_status = d.get("art_status") or "idle"
    art_error = d.get("art_error") or ""
    if art_status == "pending" and now - int(d.get("updated_ms") or 0) > 240_000:
        art_status = "error"
        art_error = art_error or "绘插画超时，请点重试"
    try:
        recipe = json.loads(d.get("recipe_json") or "{}")
    except ValueError:
        recipe = {}
    weight_g = d.get("weight_g")
    used_offset = float(d.get("used_offset_g") or 0.0)
    used = round(max(0.0, float(used_g or 0.0) + used_offset), 1)
    remaining_g = round(max(0.0, float(weight_g) - used), 1) if weight_g is not None and weight_g > 0 else None
    ref_dose = (recipe.get("dose_g") if isinstance(recipe, dict) else None) or 15
    remaining_cups = int(remaining_g // ref_dose) if (remaining_g is not None and ref_dose > 0) else None
    img_ext = d.get("image_ext") or ""
    art_ext = d.get("art_ext") or ""
    img_v = ""
    art_v = ""
    if db_path:
        base_dir = Path(db_path).parent / "beans"
        if img_ext:
            img_v = cache_media.DEFAULT_MEDIA_CACHE.file_version(base_dir / f"bean-{int(d['id'])}.{img_ext}")
        if art_ext:
            art_v = cache_media.DEFAULT_MEDIA_CACHE.file_version(base_dir / f"bean-{int(d['id'])}-art.{art_ext}")
    img_v = img_v or str(d["updated_ms"])
    art_v = art_v or str(d["updated_ms"])
    return {
        "id": d["id"],
        "name": d["name"],
        "roaster": d["roaster"],
        "origin": d["origin"],
        "variety": d["variety"],
        "process": d["process"],
        "roast_level": d["roast_level"],
        "roast_date": d["roast_date"],
        "notes": d["notes"],
        "weight_g": weight_g,
        "used_g": used,
        "remaining_g": remaining_g,
        "remaining_cups": remaining_cups,
        "recipe": recipe if isinstance(recipe, dict) and recipe else None,
        "recipe_note": d.get("recipe_note") or "",
        "has_image": bool(img_ext),
        "image_url": f"./api/beans/{d['id']}/image?v={img_v}" if img_ext else None,
        "image_thumb_url": f"./api/beans/{d['id']}/image?w=320&v={img_v}" if img_ext else None,
        "has_art": bool(art_ext),
        "art_url": f"./api/beans/{d['id']}/art?v={art_v}" if art_ext else None,
        "art_thumb_url": f"./api/beans/{d['id']}/art?w=320&v={art_v}" if art_ext else None,
        "art_status": art_status,
        "art_error": art_error,
        "art_summary": d.get("art_summary") or "",
        "show_art": bool(d.get("show_art", 1)),
        "ai_status": ai_status,
        "ai_error": ai_error,
        "freshness_stage": d.get("freshness_stage") or "",
        "freshness_label": decisions.FRESHNESS_LABELS.get(d.get("freshness_stage") or "", ""),
        "card_hint": d.get("card_hint") or "",
        "active": bool(d["active"]),
        "brew_count": int(brew_count),
        "sensory_summary": sensory_summary,
        "shared_code": (shared_stats.get("shared_code") if isinstance(shared_stats, dict) and shared_stats.get("shared_code") else (d.get("shared_code") or "")),
        "shared_stats": shared_stats,
        "created_ms": int(d["created_ms"]),
        "updated_ms": int(d["updated_ms"]),
    }


def _bean_usage_map(db, bean_id=None, *, space_id: int | None = None) -> dict[int, tuple[int, float]]:
    if bean_id is not None:
        cond, params = "bean_id=?", (bean_id,)
    elif space_id is not None:
        cond, params = "bean_id IS NOT NULL AND space_id=?", (int(space_id),)
    else:
        cond, params = "bean_id IS NOT NULL", ()
    return {
        r["bean_id"]: (r["cnt"], float(r["used_g"] or 0.0))
        for r in db.execute(
            "SELECT bean_id, count(*) AS cnt, COALESCE(SUM(COALESCE(dose_g, 0)), 0) AS used_g "
            f"FROM brews WHERE {cond} AND duration_ms >= 15000 AND final_cg > 0 GROUP BY bean_id",
            params,
        )
    }


def list_beans(db, db_path: str | None = None, *, space_id: int = 0) -> list[dict]:
    from server import shared_beans
    sid = int(space_id)
    usage = _bean_usage_map(db, space_id=sid)
    smap = sensory.bean_sensory_map(db, space_id=sid)
    rows = db.execute("SELECT * FROM beans WHERE space_id=? ORDER BY created_ms DESC, id DESC LIMIT 100", (sid,)).fetchall()
    sh_map = shared_beans.shared_stats_map(db, rows)
    return [
        public_bean(r, *usage.get(r["id"], (0, 0.0)), db_path=db_path, sensory_summary=smap.get(r["id"]), shared_stats=sh_map.get(int(r["id"])))
        for r in rows
    ]


def get_bean(db, bean_id: int, db_path: str | None = None, *, space_id: int | None = None) -> dict:
    from server import shared_beans
    if space_id is None:
        row = db.execute("SELECT * FROM beans WHERE id=?", (bean_id,)).fetchone()
    else:
        row = db.execute("SELECT * FROM beans WHERE id=? AND space_id=?", (bean_id, int(space_id))).fetchone()
    if not row:
        raise LookupError("bean not found")
    usage = _bean_usage_map(db, bean_id)
    smap = sensory.bean_sensory_map(db, bean_id)
    sh_map = shared_beans.shared_stats_map(db, [row])
    return public_bean(row, *usage.get(bean_id, (0, 0.0)), db_path=db_path, sensory_summary=smap.get(bean_id), shared_stats=sh_map.get(int(row["id"])))


def get_active_bean(db, db_path: str | None = None, *, space_id: int = 0) -> dict | None:
    row = db.execute("SELECT id FROM beans WHERE space_id=? AND active=1 ORDER BY updated_ms DESC LIMIT 1", (int(space_id),)).fetchone()
    return get_bean(db, row["id"], db_path=db_path) if row else None


def _clean_roast_date(value):
    value = _clean_str(value, 40)
    if not value:
        return ""
    match = re.fullmatch(r"(\d{4})[-/.年](\d{1,2})[-/.月](\d{1,2})日?", value)
    if match:
        try:
            return date(*map(int, match.groups())).isoformat()
        except ValueError:
            pass
    raise ValueError("请输入有效的烘焙日期")


def _clean_weight(val):
    if val is None or val == "":
        return None
    if type(val) not in (int, float) or val <= 0 or val > 5000:
        raise ValueError("豆子克重需在 1..5000g 之间")
    return round(float(val), 1)


def _clean_used_g(val):
    if val is None or val == "":
        return None
    if type(val) not in (int, float) or val < 0 or val > 5000:
        raise ValueError("已用克重需在 0..5000g 之间")
    return round(float(val), 1)


def _clean_flavors(val: str) -> str:
    s = re.sub(r"^(?:风味预期|风味参考|参考风味|风味)[：:]\s*", "", str(val or "").strip())
    s = re.sub(r"[（(][^）)]*(?:推定|推断|未标注|豆卡|产区|预期|参考)[^）)]*[）)]", "", s)
    return re.sub(r"\s+", " ", s).strip(" ·,，;；")[:300]


def _clean_str(val, max_len: int) -> str:
    if val is None:
        return ""
    if not isinstance(val, str):
        raise ValueError("字段格式不正确")
    s = val.strip()
    if len(s) > max_len:
        raise ValueError("内容超出长度限制")
    return s


def create_bean(db, db_path: str, payload: dict, *, space_id: int = 0) -> tuple[dict, bool]:
    """Create a bean entry (with optional compressed card image). Returns (bean_dict, has_image)."""
    if not isinstance(payload, dict):
        raise ValueError("参数格式不正确")
    sid = int(space_id)
    img_data = payload.get("image_data")
    raw_img, ext = (decode_image_data(img_data) if img_data else (None, ""))
    if raw_img:
        raw_img, ext = optimize_image_bytes(
            raw_img, ext, target_ext=("jpg" if ext == "jpg" else "webp"), max_side=1200, quality=80,
        )
    name = _clean_str(payload.get("name", ""), 100)
    roaster = _clean_str(payload.get("roaster", ""), 80)
    origin = _clean_str(payload.get("origin", ""), 100)
    variety = _clean_str(payload.get("variety", ""), 80)
    process = _clean_str(payload.get("process", ""), 80)
    roast_level = _clean_str(payload.get("roast_level", ""), 40)
    roast_date = _clean_roast_date(payload.get("roast_date"))
    notes = _clean_str(payload.get("notes", ""), 300)
    weight_g = _clean_weight(payload.get("weight_g"))
    set_active = bool(payload.get("active", True))
    if not raw_img and not name:
        raise ValueError("请拍照上传豆卡，或至少填写豆子名称")
    if not name and raw_img:
        name = "正在识别豆卡..."
    now = time.time_ns() // 1_000_000
    with db:
        if set_active:
            db.execute("UPDATE beans SET active=0 WHERE space_id=? AND active=1", (sid,))
        bean_id = db.execute(
            """INSERT INTO beans(
                name, roaster, origin, variety, process, roast_level, roast_date, notes, weight_g,
                image_ext, ai_status, active, created_ms, updated_ms, space_id
            ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)""",
            (name, roaster, origin, variety, process, roast_level, roast_date, notes, weight_g,
             ext, "idle", int(set_active), now, now, sid),
        ).lastrowid
    if raw_img:
        save_image(db_path, bean_id, raw_img, ext)
    return get_bean(db, bean_id, db_path=db_path, space_id=sid), bool(raw_img)


def update_bean(db, db_path: str, bean_id: int, payload: dict, *, space_id: int = 0) -> tuple[dict, bool]:
    if not isinstance(payload, dict) or not payload:
        raise ValueError("参数格式不正确")
    sid = int(space_id)
    existing = db.execute("SELECT * FROM beans WHERE id=? AND space_id=?", (bean_id, sid)).fetchone()
    if not existing:
        raise LookupError("bean not found")
    allowed = {"name", "roaster", "origin", "variety", "process", "roast_level", "roast_date", "notes", "weight_g", "used_g", "active", "image_data", "show_art"}
    if set(payload) - allowed:
        raise ValueError("包含不支持的字段")
    updates = {}
    limits = {"name": 100, "roaster": 80, "origin": 100, "variety": 80, "process": 80,
              "roast_level": 40, "notes": 300}
    for k, mx in limits.items():
        if k in payload:
            updates[k] = _clean_str(payload[k], mx)
    if "roast_date" in payload:
        updates["roast_date"] = _clean_roast_date(payload["roast_date"])
        if updates["roast_date"] != existing["roast_date"]:
            updates["freshness_stage"] = ""
    if "weight_g" in payload:
        updates["weight_g"] = _clean_weight(payload["weight_g"])
    if "used_g" in payload:
        desired_used = _clean_used_g(payload["used_g"])
        if desired_used is not None:
            _, brew_used = _bean_usage_map(db, bean_id).get(bean_id, (0, 0.0))
            updates["used_offset_g"] = round(desired_used - float(brew_used or 0.0), 1)
    if "show_art" in payload:
        if type(payload["show_art"]) is not bool:
            raise ValueError("show_art 格式不正确")
        updates["show_art"] = int(payload["show_art"])
    new_img = False
    raw_img, ext = None, ""
    if "image_data" in payload and payload["image_data"]:
        raw_img, ext = decode_image_data(payload["image_data"])
        raw_img, ext = optimize_image_bytes(
            raw_img, ext, target_ext=("jpg" if ext == "jpg" else "webp"), max_side=1200, quality=80,
        )
        updates["image_ext"] = ext
        if "show_art" not in payload:
            updates["show_art"] = 0
        new_img = True
    now = time.time_ns() // 1_000_000
    updates["updated_ms"] = now
    with db:
        if payload.get("active") is True:
            db.execute("UPDATE beans SET active=0 WHERE space_id=? AND active=1", (sid,))
            updates["active"] = 1
        elif payload.get("active") is False:
            updates["active"] = 0
        cols = ",".join(f"{k}=?" for k in updates)
        db.execute(f"UPDATE beans SET {cols} WHERE id=? AND space_id=?", (*updates.values(), bean_id, sid))
        if "name" in updates and updates["name"]:
            db.execute("UPDATE brews SET bean=? WHERE bean_id=? AND space_id=? AND (bean='' OR bean=?)",
                       (updates["name"], bean_id, sid, existing["name"]))
    if raw_img:
        save_image(db_path, bean_id, raw_img, ext)
    return get_bean(db, bean_id, db_path=db_path, space_id=sid), new_img


def activate_bean(db, bean_id: int, db_path: str | None = None, *, space_id: int = 0) -> dict:
    sid = int(space_id)
    if not db.execute("SELECT 1 FROM beans WHERE id=? AND space_id=?", (bean_id, sid)).fetchone():
        raise LookupError("bean not found")
    now = time.time_ns() // 1_000_000
    with db:
        db.execute("UPDATE beans SET active=0 WHERE space_id=? AND active=1", (sid,))
        db.execute("UPDATE beans SET active=1, updated_ms=? WHERE id=? AND space_id=?", (now, bean_id, sid))
    return get_bean(db, bean_id, db_path=db_path, space_id=sid)


def delete_bean(db, db_path: str, bean_id: int, *, space_id: int = 0) -> dict | None:
    """Hard-delete a bean, unlink historical brews while preserving bean text, promote next active bean, and remove media."""
    sid = int(space_id)
    bid = int(bean_id)
    existing = db.execute("SELECT id, name, active FROM beans WHERE id=? AND space_id=?", (bid, sid)).fetchone()
    if not existing:
        raise LookupError("bean not found")
    bean_name = existing["name"] or ""
    was_active = bool(existing["active"])
    with db:
        db.execute(
            """UPDATE brews
               SET bean = CASE WHEN COALESCE(TRIM(bean), '') = '' THEN ? ELSE bean END,
                   bean_id = NULL
               WHERE bean_id=? AND space_id=?""",
            (bean_name, bid, sid),
        )
        db.execute("DELETE FROM beans WHERE id=? AND space_id=?", (bid, sid))
        if was_active:
            nxt = db.execute(
                "SELECT id FROM beans WHERE space_id=? ORDER BY updated_ms DESC, id DESC LIMIT 1",
                (sid,),
            ).fetchone()
            if nxt:
                db.execute("UPDATE beans SET active=1 WHERE id=? AND space_id=?", (int(nxt["id"]), sid))
    remove_bean_media(db_path, bid)
    return get_active_bean(db, db_path=db_path, space_id=sid)


def call_openai_bean_analysis(
    api_key: str,
    bean: dict,
    image_bytes: bytes | None = None,
    image_mime: str | None = None,
    model: str = DEFAULT_SOL_MODEL,
    effort: str = "medium",
    endpoint: str = DEFAULT_ENDPOINT,
    timeout: int = 120,
    usage_out: dict | None = None,
) -> dict:
    user_parts = []
    info = {k: bean.get(k, "") for k in ("name", "roaster", "origin", "variety", "process", "roast_level", "roast_date", "notes") if bean.get(k) and bean.get(k) != "正在识别豆卡..."}
    if image_bytes and image_mime:
        b64 = base64.b64encode(image_bytes).decode("ascii")
        user_parts.append({
            "type": "input_text",
            "text": "请识别这张咖啡豆卡/豆袋图片中的真实豆子信息，并生成一套适合 V60 手冲的起始冲煮配方。"
                    + (f"\n用户已补充信息：{json.dumps(info, ensure_ascii=False)}" if info else ""),
        })
        user_parts.append({
            "type": "input_image",
            "image_url": f"data:{image_mime};base64,{b64}",
        })
    else:
        user_parts.append({
            "type": "input_text",
            "text": "暂无豆卡图片，请根据用户填写的豆子信息整理字段并生成一套适合 V60 手冲的起始冲煮配方：\n"
                    + json.dumps(info, ensure_ascii=False),
        })

    payload = {
        "model": model,
        "reasoning": {"effort": effort},
        "max_output_tokens": 5000,
        "input": [
            {"role": "system", "content": BEAN_SYSTEM_PROMPT},
            {"role": "user", "content": user_parts},
        ],
        "text": {
            "format": {
                "type": "json_schema",
                "name": "coffee_bean_card",
                "strict": True,
                "schema": BEAN_SCHEMA,
            }
        },
    }
    try:
        data = cache_media.https_post_json(
            endpoint,
            payload,
            headers={"Authorization": "Bearer " + api_key, "Content-Type": "application/json"},
            timeout=timeout,
        )
    except urllib.error.HTTPError as e:
        detail = e.read().decode("utf-8", errors="replace")[:300]
        raise RuntimeError(f"OpenAI HTTP {e.code}: {detail}") from None
    except Exception as e:
        raise RuntimeError(f"OpenAI request failed: {e}") from None

    if data.get("status") not in (None, "completed"):
        raise RuntimeError(f"OpenAI incomplete status: {data.get('status')}")

    if usage_out is not None:
        usage_out.update(usage_ledger.parse_responses_usage(data))
        usage_out["_model"] = data.get("model", model)
    raw_text = ""
    for item in data.get("output", []):
        if item.get("type") == "message":
            for part in item.get("content", []):
                if part.get("type") in ("output_text", "text") and part.get("text"):
                    raw_text += part["text"]
    if not raw_text:
        raise RuntimeError("OpenAI returned empty bean analysis")
    return json.loads(raw_text)


class BeanAnalyzer:
    """Async OpenAI vision card parser and starter-recipe generator."""

    def __init__(self, store, api_key: str | None = None, model: str = DEFAULT_SOL_MODEL,
                 effort: str = "medium", caller=None, triage_caller=None,
                 freshness_caller=None, max_per_day: int = MAX_RUNS_PER_DAY):
        self.store = store
        self.api_key = (api_key or "").strip()
        self.model = model
        self.effort = effort
        self.caller = caller or call_openai_bean_analysis
        self.triage_caller = triage_caller or (decisions.triage_bean_card if caller is None else None)
        self.freshness_caller = freshness_caller or (decisions.assess_bean_freshness if caller is None else None)
        self.max_per_day = max_per_day
        self.on_ready = None
        self._lock = threading.Lock()
        self._inflight: set[int] = set()

    @property
    def enabled(self) -> bool:
        return bool(self.api_key)

    def schedule(self, bean_id: int) -> str:
        if not self.enabled:
            raise RuntimeError("AI 识卡尚未配置 API Key")
        with self._lock:
            if bean_id in self._inflight:
                return "pending"
            now = time.time_ns() // 1_000_000
            day = _today_cn()
            with closing(self.store.connect()) as db:
                row = db.execute("SELECT id, ai_status, updated_ms, space_id FROM beans WHERE id=?", (bean_id,)).fetchone()
                if not row:
                    raise LookupError("bean not found")
                if row["ai_status"] == "pending" and now - int(row["updated_ms"] or 0) <= STALE_PENDING_MS:
                    return "pending"
                if self.max_per_day and self.max_per_day > 0:
                    used_row = db.execute("SELECT count FROM ai_daily_usage WHERE day=?", (day,)).fetchone()
                    if (used_row["count"] if used_row else 0) >= self.max_per_day:
                        raise PermissionError(f"今日 AI 调用次数已达上限（{self.max_per_day} 次），明天再试")
                spaces.consume_space_ai_quota(db, int(row["space_id"] or 0))
                with db:
                    db.execute("UPDATE beans SET ai_status='pending', ai_error='', updated_ms=? WHERE id=?",
                               (now, bean_id))
                    db.execute("INSERT INTO ai_daily_usage(day, count) VALUES (?, 1) ON CONFLICT(day) DO UPDATE SET count=count+1",
                               (day,))
            self._inflight.add(bean_id)

        if hasattr(self.store, "bump"):
            self.store.bump()
        cache_media.AI_EXECUTOR.submit(self._run, bean_id)
        return "started"

    def _run(self, bean_id: int) -> None:
        t0 = time.perf_counter()
        u_box: dict = {}
        try:
            with closing(self.store.connect()) as db:
                try:
                    bean = get_bean(db, bean_id)
                except LookupError:
                    return
                img_bytes, img_mime = None, None
                if bean["has_image"]:
                    img_bytes, img_mime = read_image(db, self.store.path, bean_id)

            # Scenario 2: Ultra-cheap gpt-6-luna pre-OCR gatekeeper for uploaded bean card photos.
            card_hint = ""
            if img_bytes and img_mime and self.triage_caller:
                try:
                    tri = self.triage_caller(self.api_key, img_bytes, img_mime, store=self.store, bean_id=bean_id)
                    if not tri.get("is_bean_card", True):
                        now = time.time_ns() // 1_000_000
                        with closing(self.store.connect()) as db:
                            with db:
                                cur_tri = db.execute(
                                    "UPDATE beans SET ai_status='error', ai_error=?, card_hint=?, updated_ms=? WHERE id=?",
                                    ("这张图不像咖啡豆卡或豆袋，请点换图重拍豆卡", "非豆卡图片，已跳过识卡", now, bean_id),
                                )
                        if cur_tri.rowcount and hasattr(self.store, "bump"):
                            self.store.bump()
                        return
                    if tri.get("is_blurry"):
                        card_hint = "图片局部偏糊，识别如有偏差可点换图重拍"
                    elif not tri.get("has_details", True):
                        card_hint = "本面参数较少，可补拍背面产区/烘焙信息面"
                except Exception as te:
                    logging.warning("Bean card triage fallback for bean %d: %s", bean_id, te)

            if self.caller is call_openai_bean_analysis:
                parsed = self.caller(
                    self.api_key, bean, image_bytes=img_bytes, image_mime=img_mime,
                    model=self.model, effort=self.effort, usage_out=u_box,
                )
            else:
                parsed = self.caller(
                    self.api_key, bean, image_bytes=img_bytes, image_mime=img_mime,
                    model=self.model, effort=self.effort,
                )
            ocr_ms = int((time.perf_counter() - t0) * 1000)
            now = time.time_ns() // 1_000_000
            with closing(self.store.connect()) as db:
                db.execute("BEGIN IMMEDIATE")
                cur = db.execute("SELECT * FROM beans WHERE id=?", (bean_id,)).fetchone()
                if not cur:
                    db.rollback()
                    return
                # Keep user-typed values if already filled; replace placeholder name.
                new_name = parsed.get("name", "").strip() or ("" if cur["name"] == "正在识别豆卡..." else cur["name"]) or f"豆子 #{bean_id}"
                final_name = cur["name"] if (cur["name"] and cur["name"] != "正在识别豆卡...") else new_name
                parsed_wt = parsed.get("weight_g")
                auto_wt = round(float(parsed_wt), 1) if (isinstance(parsed_wt, (int, float)) and 1 <= parsed_wt <= 5000) else None
                vals = {
                    "name": final_name[:100],
                    "roaster": (cur["roaster"] or parsed.get("roaster", "").strip())[:80],
                    "origin": (cur["origin"] or parsed.get("origin", "").strip())[:100],
                    "variety": (cur["variety"] or parsed.get("variety", "").strip())[:80],
                    "process": (cur["process"] or parsed.get("process", "").strip())[:80],
                    "roast_level": (cur["roast_level"] or parsed.get("roast_level", "").strip())[:40],
                    "roast_date": (cur["roast_date"] or parsed.get("roast_date", "").strip())[:40],
                    "notes": (cur["notes"] or _clean_flavors(parsed.get("flavor_notes", "")))[:300],
                    "weight_g": cur["weight_g"] if cur["weight_g"] is not None else auto_wt,
                    "recipe_json": json.dumps(parsed.get("recipe") or {}, ensure_ascii=False),
                    "card_hint": card_hint,
                    "ai_status": "ready",
                    "ai_error": "",
                    "updated_ms": now,
                }
                with db:
                    cols = ",".join(f"{k}=?" for k in vals)
                    db.execute(f"UPDATE beans SET {cols} WHERE id=?", (*vals.values(), bean_id))
                    db.execute("UPDATE brews SET bean=? WHERE bean_id=? AND (bean='' OR bean='正在识别豆卡...')",
                               (vals["name"], bean_id))
            if hasattr(self.store, "bump"):
                self.store.bump()
            usage_ledger.record_usage(
                self.store, feature="bean_ocr", model=u_box.get("_model", self.model), effort=self.effort,
                ref_type="bean", ref_id=bean_id, usage=u_box,
                latency_ms=ocr_ms, status="ok",
            )
            # Scenario 5: Instant freshness stage check if roast_date was identified.
            if self.freshness_caller and vals["roast_date"]:
                try:
                    stage = self.freshness_caller(
                        self.api_key,
                        {"today": _today_cn(), "roast_date": vals["roast_date"], "roast_level": vals["roast_level"], "notes": vals["notes"]},
                        store=self.store, bean_id=bean_id,
                    )
                    if stage:
                        with closing(self.store.connect()) as db:
                            with db:
                                db.execute("UPDATE beans SET freshness_stage=?, updated_ms=? WHERE id=? AND roast_date=?",
                                           (stage, time.time_ns() // 1_000_000, bean_id, vals["roast_date"]))
                        if hasattr(self.store, "bump"):
                            self.store.bump()
                except Exception as fe:
                    logging.warning("Bean freshness check skipped for bean %d: %s", bean_id, fe)
            logging.info("Bean analysis ready for bean %d (%s)", bean_id, vals["name"])
            if self.on_ready:
                try:
                    self.on_ready(int(cur["space_id"] or 0))
                except TypeError:
                    self.on_ready()
                except Exception:
                    logging.warning("Bean post-analysis hook failed for bean %d", bean_id)
        except Exception as e:
            logging.exception("Bean analysis failed for bean %d", bean_id)
            now = time.time_ns() // 1_000_000
            with closing(self.store.connect()) as db:
                with db:
                    cur_err = db.execute(
                        "UPDATE beans SET ai_status='error', ai_error=?, updated_ms=? WHERE id=?",
                        (str(e)[:240], now, bean_id),
                    )
            if cur_err.rowcount and hasattr(self.store, "bump"):
                self.store.bump()
            usage_ledger.record_usage(
                self.store, feature="bean_ocr", model=self.model, effort=self.effort,
                ref_type="bean", ref_id=bean_id,
                latency_ms=int((time.perf_counter() - t0) * 1000), status="error", error=str(e),
            )
        finally:
            with self._lock:
                self._inflight.discard(bean_id)


def handle_post(store, route: str, body, *, space_id: int, is_owner: bool,
                bean_analyzer, bean_illustrator, schedule_advisor) -> dict | None:
    """Dispatch POST /api/beans* mutations with space isolation & owner checks."""
    sid = int(space_id)
    if route == "/api/beans":
        spaces.require_operator(sid, is_owner, "仅吧主可以添加豆子")
        with closing(store.connect()) as db:
            bean, has_img = create_bean(db, store.path, body, space_id=sid)
        store.bump()
        scheduled_ocr = False
        if (has_img or (isinstance(body, dict) and body.get("analyze", True))) and bean_analyzer and bean_analyzer.enabled:
            try:
                bean_analyzer.schedule(bean["id"])
                scheduled_ocr = True
            except PermissionError:
                pass
        if not scheduled_ocr:
            schedule_advisor(space_id=sid)
        with closing(store.connect()) as db:
            res = get_bean(db, bean["id"], db_path=store.path, space_id=sid)
            res["_versions"] = store.current_versions(db, space_id=sid)
        return res

    m = RE_BEAN_ID.fullmatch(route)
    if m:
        spaces.require_operator(sid, is_owner, "仅吧主可以编辑豆子")
        if isinstance(body, dict) and (set(body) & {"weight_g", "used_g"}):
            spaces.require_owner(sid, is_owner, "仅吧主可以调整豆库库存")
        bean_id = int(m.group(1))
        with closing(store.connect()) as db:
            _, new_img = update_bean(db, store.path, bean_id, body, space_id=sid)
        store.bump()
        scheduled_ocr = False
        if new_img and bean_analyzer and bean_analyzer.enabled:
            try:
                bean_analyzer.schedule(bean_id)
                scheduled_ocr = True
            except PermissionError:
                pass
        if not scheduled_ocr and isinstance(body, dict) and (set(body) & {"weight_g", "used_g", "roast_date", "name", "roast_level", "notes", "active"}):
            schedule_advisor(space_id=sid)
        with closing(store.connect()) as db:
            res = get_bean(db, bean_id, db_path=store.path, space_id=sid)
            res["_versions"] = store.current_versions(db, space_id=sid)
        return res

    m = RE_BEAN_ACTIVATE.fullmatch(route)
    if m:
        spaces.require_operator(sid, is_owner, "仅吧主可以切换当前豆子")
        bean_id = int(m.group(1))
        with closing(store.connect()) as db:
            res = activate_bean(db, bean_id, db_path=store.path, space_id=sid)
            store.bump()
            res["_versions"] = store.current_versions(db, space_id=sid)
        schedule_advisor(space_id=sid)
        return res

    m = RE_BEAN_ANALYZE.fullmatch(route)
    if m:
        spaces.require_operator(sid, is_owner, "仅吧主可以识别豆卡")
        bean_id = int(m.group(1))
        if not bean_analyzer or not bean_analyzer.enabled:
            raise RuntimeError("AI 识卡尚未启用")
        with closing(store.connect()) as db:
            get_bean(db, bean_id, space_id=sid)
        bean_analyzer.schedule(bean_id)
        with closing(store.connect()) as db:
            res = get_bean(db, bean_id, db_path=store.path, space_id=sid)
            res["_versions"] = store.current_versions(db, space_id=sid)
        return res

    m = RE_BEAN_ILLUSTRATE.fullmatch(route)
    if m:
        spaces.require_operator(sid, is_owner, "仅吧主可以生成豆卡插画")
        bean_id = int(m.group(1))
        if not bean_illustrator or not bean_illustrator.enabled:
            raise RuntimeError("AI 手绘插画尚未启用")
        with closing(store.connect()) as db:
            get_bean(db, bean_id, space_id=sid)
        bean_illustrator.schedule(bean_id)
        with closing(store.connect()) as db:
            res = get_bean(db, bean_id, db_path=store.path, space_id=sid)
            res["_versions"] = store.current_versions(db, space_id=sid)
        return res

    m = RE_BEAN_DELETE.fullmatch(route)
    if m:
        spaces.require_owner(sid, is_owner, "仅吧主可以删除豆子")
        bean_id = int(m.group(1))
        with closing(store.connect()) as db:
            active_bean = delete_bean(db, store.path, bean_id, space_id=sid)
        store.bump()
        schedule_advisor(space_id=sid)
        with closing(store.connect()) as db:
            vers = store.current_versions(db, space_id=sid)
        return {"ok": True, "id": bean_id, "active_bean": active_bean, "_versions": vers}

    return None
