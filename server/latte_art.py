"""Latte art photo wall storage, thumbnail delivery, and Leon honest vision critique."""
import base64
import json
import logging
import os
import re
import threading
import time
import urllib.error
import urllib.parse
from contextlib import closing
from pathlib import Path

from server import beans, cache_media, comment_coach, spaces, usage_ledger
from server.ai_review import (
    DEFAULT_ENDPOINT,
    DEFAULT_GEMINI_ENDPOINT,
    DEFAULT_GEMINI_MODEL,
    DEFAULT_SOL_MODEL,
    LEON_PERSONA,
    MAX_RUNS_PER_DAY,
    STALE_PENDING_MS,
    _consume_daily_quota,
)

VALID_PATTERNS = ("爱心", "郁金香", "树叶", "天鹅", "组合图", "自由练习")
VALID_GUIDES = ("heart", "tulip", "rosetta", "swan", "base")
VALID_FOCUS_STAGES = ("integrate", "pour", "cut")
RE_LATTE_ID = re.compile(r"/api/latte/([1-9][0-9]*)\Z")
RE_LATTE_IMAGE = re.compile(r"/api/latte/([1-9][0-9]*)/image\Z")
RE_LATTE_REVIEW = re.compile(r"/api/latte/([1-9][0-9]*)/review\Z")
RE_LATTE_DELETE = re.compile(r"/api/latte/([1-9][0-9]*)/delete\Z")

LATTE_CRITIQUE_SCHEMA = {
    "type": "object",
    "properties": {
        "detected_pattern": {"type": "string"},
        "overall_score": {"type": "integer"},
        "scores": {
            "type": "object",
            "properties": {
                "foam": {"type": "integer"},
                "contrast": {"type": "integer"},
                "symmetry": {"type": "integer"},
                "pull_through": {"type": "integer"},
            },
            "required": ["foam", "contrast", "symmetry", "pull_through"],
            "additionalProperties": False,
        },
        "verdict": {"type": "string"},
        "issues": {"type": "array", "items": {"type": "string"}},
        "strength": {"type": "string"},
        "next_drill": {
            "type": "object",
            "properties": {
                "focus": {"type": "string"},
                "milk_tip": {"type": "string"},
                "pour_tip": {"type": "string"},
                "pattern_guide": {"type": "string", "enum": ["heart", "tulip", "rosetta", "swan", "base"]},
                "focus_stage": {"type": "string", "enum": ["integrate", "pour", "cut"]},
                "start_fill_pct": {"type": "integer"},
            },
            "required": ["focus", "milk_tip", "pour_tip", "pattern_guide", "focus_stage", "start_fill_pct"],
            "additionalProperties": False,
        },
    },
    "required": [
        "detected_pattern", "overall_score", "scores",
        "verdict", "issues", "strength", "next_drill",
    ],
    "additionalProperties": False,
}

LATTE_SYSTEM_PROMPT = LEON_PERSONA + """

现在你在「分杯 · 拉花照片墙」担任拉花教练，用户上传了一张自己的拉花实拍图（可能附带自评备注或目标图案）。
请严格按专业咖啡师的标准看图点评，帮他下一杯肉眼可见地进步：

硬性底线（严禁敷衍夸奖）：
1. **禁止彩虹屁和客套虚夸**：不要说「太棒了」「很不错继续保持」这类没营养的话；哪怕是高水平作品，也必须挑出 1–2 个最能再提一档的具体细节（如边缘奶泡厚度、起白点偏晚、推压幅度不够、收尾略急）。
2. **如实打分，拉开区分度**：
   - `scores` 四项各 1–5 分（整数）：`foam`（奶泡绵密与光泽，有大泡/厚堆/水奶分离直接扣分）、`contrast`（油脂与奶泡黑白对比度，融合冲花发灰直接扣分）、`symmetry`（图案居中、左右对称与杯面占空比）、`pull_through`（收尾拉断干不干净、有无拖尾糊尖）。
   - `overall_score` 为 1–100 整数：未成型/奶泡失控 40–58；基础轮廓出现但问题明显 59–72；清晰对称有小瑕疵 73–83；稳定出片咖啡馆出品级 84–91；极高完成度 92–96。绝不把普通练习虚高到 85+。
3. **直指画面具体问题 + 给出能照着练的动作**：
   - `detected_pattern`：识别实际画面图案（2–8 字，如「三层郁金香」「基础爱心」「压纹树叶」「天鹅」「奶泡初练」；若不是拉花照片则写「非拉花图」并在 verdict 温和提醒上传杯口俯拍图）。
   - `verdict`：1 句一针见血的大白话总评（<=48 字），先点最核心的因果关系（例：「对比够亮，但奶泡打厚了，落点偏后导致心形推不开」）。
   - `issues`：2–3 条从照片上**真实看见的硬伤**（每条 <=58 字，具体到方位/形态/成因，不要泛泛而谈）。
   - `strength`：1 条真正做对了的实话（<=36 字，不硬凑）。
   - `next_drill`：
     * `focus`：下一杯**只攻这一件事**，一句干脆动作口令（<=34 字）。
     * `milk_tip`：打奶打发量、绵密融合高度与画圈手法的具体改法（<=68 字）。
     * `pour_tip`：液面几分满起图、缸嘴贴近液面位置、推压/摆动与收尾抬高拉断的具体改法（<=68 字）。
     * `pattern_guide`：按用户当前目标或最适合下一杯练的基础图选 `heart` / `tulip` / `rosetta` / `swan` / `base` 之一，用于渲染双视角动作示意图。
     * `focus_stage`：选本杯最需要先改的动作阶段：`integrate`（高处融合与奶泡状态）、`pour`（贴近液面起白与推压摆动）或 `cut`（垂直抬高拉断收尾）。
     * `start_fill_pct`：建议起白时的杯内液面高度百分比（整数 45–75，如 60 代表六分满起图）。
4. 全中文输出，严禁任何 emoji。"""


def initialize(db) -> None:
    db.executescript("""
        CREATE TABLE IF NOT EXISTS latte_arts (
            id INTEGER PRIMARY KEY,
            author TEXT NOT NULL DEFAULT '',
            client_id TEXT NOT NULL DEFAULT '',
            title TEXT NOT NULL DEFAULT '',
            pattern TEXT NOT NULL DEFAULT '',
            note TEXT NOT NULL DEFAULT '',
            image_ext TEXT NOT NULL DEFAULT '',
            ai_status TEXT NOT NULL DEFAULT 'idle',
            ai_error TEXT NOT NULL DEFAULT '',
            ai_json TEXT NOT NULL DEFAULT '{}',
            liked INTEGER NOT NULL DEFAULT 0,
            created_ms INTEGER NOT NULL,
            updated_ms INTEGER NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_latte_arts_order ON latte_arts(created_ms DESC, id DESC);
    """)


def latte_dir(db_path: str) -> Path:
    d = Path(db_path).parent / "latte"
    d.mkdir(parents=True, exist_ok=True)
    return d


def save_latte_image(db_path: str, art_id: int, raw: bytes, ext: str) -> None:
    d = latte_dir(db_path)
    for old_ext in ("jpg", "png", "webp"):
        old = d / f"latte-{int(art_id)}.{old_ext}"
        if old_ext != ext and old.exists():
            old.unlink(missing_ok=True)
    target = d / f"latte-{int(art_id)}.{ext}"
    tmp = d / f".latte-{int(art_id)}.{ext}.tmp"
    tmp.write_bytes(raw)
    os.replace(tmp, target)
    cache_media.DEFAULT_MEDIA_CACHE.invalidate_file(target)


def remove_latte_image(db_path: str, art_id: int) -> None:
    d = Path(db_path).parent / "latte"
    if not d.is_dir():
        return
    for ext in ("jpg", "png", "webp"):
        p = d / f"latte-{int(art_id)}.{ext}"
        if p.exists():
            cache_media.DEFAULT_MEDIA_CACHE.invalidate_file(p)
            p.unlink(missing_ok=True)


def resolve_latte_image_path(db, db_path: str, art_id: int, *, space_id: int | None = None) -> tuple[Path, str]:
    if space_id is None:
        row = db.execute("SELECT image_ext FROM latte_arts WHERE id=?", (int(art_id),)).fetchone()
    else:
        row = db.execute("SELECT image_ext FROM latte_arts WHERE id=? AND space_id=?", (int(art_id), int(space_id))).fetchone()
    if not row or not row["image_ext"]:
        raise LookupError("latte image not found")
    ext = row["image_ext"]
    if ext not in ("jpg", "png", "webp"):
        raise LookupError("latte image not found")
    path = latte_dir(db_path) / f"latte-{int(art_id)}.{ext}"
    if not path.is_file():
        raise LookupError("latte image not found")
    return path, ext


def _public_latte(row, *, client_id: str = "", db_path: str | None = None) -> dict:
    try:
        critique = json.loads(row["ai_json"] or "{}")
    except ValueError:
        critique = {}
    if not isinstance(critique, dict):
        critique = {}
    ai_status = row["ai_status"] or "idle"
    now_ms = time.time_ns() // 1_000_000
    if ai_status == "pending" and row["updated_ms"] and now_ms - int(row["updated_ms"]) > STALE_PENDING_MS:
        ai_status = "error"
    has_img = bool(row["image_ext"])
    img_v = ""
    if has_img and db_path:
        img_v = cache_media.DEFAULT_MEDIA_CACHE.file_version(
            Path(db_path).parent / "latte" / f"latte-{row['id']}.{row['image_ext']}"
        )
    qs_v = f"v={img_v}" if img_v else f"v={row['updated_ms']}"
    return {
        "id": row["id"],
        "author": row["author"] or "咖友",
        "is_mine": bool(client_id and row["client_id"] and row["client_id"] == client_id),
        "title": row["title"] or "",
        "pattern": row["pattern"] or "",
        "note": row["note"] or "",
        "has_image": has_img,
        "image_url": f"./api/latte/{row['id']}/image?{qs_v}" if has_img else None,
        "image_thumb_url": f"./api/latte/{row['id']}/image?w=420&{qs_v}" if has_img else None,
        "ai_status": ai_status,
        "ai_error": row["ai_error"] or ("点评超时，请重试" if ai_status == "error" and row["ai_status"] == "pending" else ""),
        "critique": critique if critique.get("verdict") else None,
        "liked": bool(row["liked"]),
        "created_ms": int(row["created_ms"]),
        "updated_ms": int(row["updated_ms"]),
    }


def list_latte_arts(db, *, client_id: str = "", db_path: str | None = None, limit: int = 80, space_id: int = 0) -> list[dict]:
    rows = db.execute(
        "SELECT * FROM latte_arts WHERE space_id=? ORDER BY created_ms DESC, id DESC LIMIT ?",
        (int(space_id), int(limit)),
    ).fetchall()
    return [_public_latte(r, client_id=client_id, db_path=db_path) for r in rows]


def get_latte_art(db, art_id: int, *, client_id: str = "", db_path: str | None = None, space_id: int | None = None) -> dict:
    if space_id is None:
        row = db.execute("SELECT * FROM latte_arts WHERE id=?", (int(art_id),)).fetchone()
    else:
        row = db.execute("SELECT * FROM latte_arts WHERE id=? AND space_id=?", (int(art_id), int(space_id))).fetchone()
    if not row:
        raise LookupError("latte art not found")
    return _public_latte(row, client_id=client_id, db_path=db_path)


def create_latte_art(
    db,
    db_path: str,
    body: dict,
    *,
    client_id: str = "",
    default_author: str = "咖友",
    space_id: int = 0,
) -> dict:
    if not isinstance(body, dict):
        raise ValueError("invalid latte art payload")
    image_data = body.get("image_data")
    if not isinstance(image_data, str) or not image_data.strip():
        raise ValueError("请先拍一张或选择拉花照片")
    raw, ext = beans.decode_image_data(image_data)
    raw, ext = beans.optimize_image_bytes(raw, ext, target_ext="webp", max_side=1280, quality=84)
    author = str(body.get("author") or "").strip()[:30] or (default_author or "咖友")
    title = str(body.get("title") or "").strip()[:60]
    pattern = str(body.get("pattern") or "").strip()[:24]
    note = str(body.get("note") or "").strip()[:300]
    now_ms = time.time_ns() // 1_000_000
    sid = int(space_id)
    with db:
        cur = db.execute(
            """INSERT INTO latte_arts(author, client_id, title, pattern, note, image_ext, ai_status, created_ms, updated_ms, space_id)
               VALUES (?, ?, ?, ?, ?, ?, 'idle', ?, ?, ?)""",
            (author, client_id[:64], title, pattern, note, ext, now_ms, now_ms, sid),
        )
        art_id = int(cur.lastrowid)
    save_latte_image(db_path, art_id, raw, ext)
    return get_latte_art(db, art_id, client_id=client_id, db_path=db_path, space_id=sid)


def update_latte_art(db, art_id: int, patch: dict, *, client_id: str = "", db_path: str | None = None,
                     space_id: int = 0, is_owner: bool = True) -> dict:
    if not isinstance(patch, dict) or not patch or set(patch) - {"liked", "title", "pattern", "note"}:
        raise ValueError("invalid latte art patch")
    sid = int(space_id)
    if not spaces.can_operate(sid, is_owner) and (set(patch) - {"liked"}):
        raise spaces.SpaceForbiddenError("仅吧主可以编辑拉花作品信息")
    updates: dict = {}
    if "liked" in patch:
        if type(patch["liked"]) is not bool:
            raise ValueError("liked must be boolean")
        updates["liked"] = 1 if patch["liked"] else 0
    for key, lim in (("title", 60), ("pattern", 24), ("note", 300)):
        if key in patch:
            if not isinstance(patch[key], str):
                raise ValueError(f"invalid {key}")
            updates[key] = patch[key].strip()[:lim]
    updates["updated_ms"] = time.time_ns() // 1_000_000
    with db:
        n = db.execute(
            "UPDATE latte_arts SET " + ",".join(f"{k}=?" for k in updates) + " WHERE id=? AND space_id=?",
            (*updates.values(), int(art_id), sid),
        ).rowcount
        if not n:
            raise LookupError("latte art not found")
    return get_latte_art(db, art_id, client_id=client_id, db_path=db_path, space_id=sid)


def delete_latte_art(db, db_path: str, art_id: int, *, space_id: int = 0) -> None:
    with db:
        n = db.execute("DELETE FROM latte_arts WHERE id=? AND space_id=?", (int(art_id), int(space_id))).rowcount
        if not n:
            raise LookupError("latte art not found")
    remove_latte_image(db_path, art_id)


def _normalize_critique(parsed: dict) -> dict:
    sc_raw = parsed.get("scores") or {}
    def _clamp5(v) -> int:
        try:
            return max(1, min(5, int(round(float(v)))))
        except (TypeError, ValueError):
            return 3
    scores = {k: _clamp5(sc_raw.get(k)) for k in ("foam", "contrast", "symmetry", "pull_through")}
    try:
        overall = max(1, min(100, int(round(float(parsed.get("overall_score") or 65)))))
    except (TypeError, ValueError):
        overall = int(round(sum(scores.values()) * 4.5))
    nd_raw = parsed.get("next_drill") or {}
    guide = str(nd_raw.get("pattern_guide") or "base").strip().lower()
    if guide not in VALID_GUIDES:
        guide = "base"
    fstage = str(nd_raw.get("focus_stage") or "").strip().lower()
    if fstage not in VALID_FOCUS_STAGES:
        low_k = min(scores, key=lambda k: scores[k])
        fstage = "integrate" if low_k in ("foam", "contrast") else ("cut" if low_k == "pull_through" else "pour")
    try:
        fill_pct = max(45, min(75, int(round(float(nd_raw.get("start_fill_pct") or 60)))))
    except (TypeError, ValueError):
        fill_pct = 60
    verdict = str(parsed.get("verdict") or "").strip()[:120]
    issues = [str(x).strip()[:120] for x in (parsed.get("issues") or []) if str(x).strip()][:3]
    if not verdict:
        raise RuntimeError("拉花点评缺少总评")
    return {
        "detected_pattern": str(parsed.get("detected_pattern") or "").strip()[:24] or "拉花练习",
        "overall_score": overall,
        "scores": scores,
        "verdict": verdict,
        "issues": issues,
        "strength": str(parsed.get("strength") or "").strip()[:80],
        "next_drill": {
            "focus": str(nd_raw.get("focus") or "").strip()[:80],
            "milk_tip": str(nd_raw.get("milk_tip") or "").strip()[:140],
            "pour_tip": str(nd_raw.get("pour_tip") or "").strip()[:140],
            "pattern_guide": guide,
            "focus_stage": fstage,
            "start_fill_pct": fill_pct,
        },
    }


def call_gemini_latte_critique(
    api_key: str,
    image_bytes: bytes,
    image_mime: str,
    meta: dict,
    *,
    model: str = DEFAULT_GEMINI_MODEL,
    endpoint_tpl: str = DEFAULT_GEMINI_ENDPOINT,
    timeout: int = 90,
    usage_out: dict | None = None,
) -> dict:
    prompt_text = (
        "请仔细观察这张拉花照片并结合用户填写的目标/备注，给出严格、直白、可照着练的点评与下一步动作：\n"
        + json.dumps(meta, ensure_ascii=False)
    )
    body = {
        "systemInstruction": {"parts": [{"text": LATTE_SYSTEM_PROMPT}]},
        "contents": [{
            "role": "user",
            "parts": [
                {"text": prompt_text},
                {"inlineData": {"mimeType": image_mime, "data": base64.b64encode(image_bytes).decode("ascii")}},
            ],
        }],
        "generationConfig": {
            "responseMimeType": "application/json",
            "responseJsonSchema": LATTE_CRITIQUE_SCHEMA,
            "thinkingConfig": {"thinkingLevel": "MEDIUM"},
            "maxOutputTokens": 8192,
            "temperature": 0.55,
        },
    }
    base_url = endpoint_tpl.format(model=urllib.parse.quote(model, safe=""))
    sep = "&" if "?" in base_url else "?"
    url = f"{base_url}{sep}key={urllib.parse.quote(api_key, safe='')}"
    last_err: Exception | None = None
    for attempt in range(3):
        cur_level = comment_coach._step_down_thinking("MEDIUM", attempt)
        req_body = body if cur_level == "MEDIUM" else {
            **body,
            "generationConfig": {**body["generationConfig"], "thinkingConfig": {"thinkingLevel": cur_level}},
        }
        try:
            data = cache_media.https_post_json(
                url, req_body, headers={"Content-Type": "application/json"}, timeout=timeout, ensure_ascii=False,
            )
        except urllib.error.HTTPError as e:
            last_err = RuntimeError(f"Gemini HTTP {e.code}: {e.read().decode('utf-8', errors='replace')[:200]}")
            if e.code in (408, 429, 500, 502, 503, 504) and attempt < 2:
                logging.warning("Gemini latte critique transient HTTP %d (attempt %d); auto-retrying", e.code, attempt + 1)
                time.sleep(0.8 * (attempt + 1))
                continue
            raise last_err from None
        except Exception as e:
            last_err = RuntimeError(f"拉花点评请求失败: {type(e).__name__}")
            if attempt < 2:
                logging.warning("Gemini latte critique network error (%s, attempt %d); auto-retrying", type(e).__name__, attempt + 1)
                time.sleep(0.8 * (attempt + 1))
                continue
            raise last_err from None
        if usage_out is not None:
            usage_out.update(usage_ledger.parse_gemini_usage(data))
            usage_out["_model"] = str(data.get("modelVersion") or model)
        cands = data.get("candidates") or []
        finish_reason = str(cands[0].get("finishReason") or "") if cands and isinstance(cands[0], dict) else ""
        if finish_reason and finish_reason != "STOP":
            logging.warning("Gemini latte critique non-STOP finishReason=%s (attempt %d, level=%s)", finish_reason, attempt + 1, cur_level)
        cparts = (cands[0].get("content") or {}).get("parts") or [] if cands else []
        raw = "".join(
            str(p.get("text") or "")
            for p in cparts
            if isinstance(p, dict) and not p.get("thought") and p.get("text")
        ).strip()
        if not raw:
            last_err = RuntimeError(f"拉花点评返回为空 ({finish_reason or 'empty'})")
            if attempt < 2:
                continue
            raise last_err
        try:
            return _normalize_critique(comment_coach._extract_json_obj(raw))
        except json.JSONDecodeError as exc:
            last_err = exc
            if attempt < 2:
                logging.warning("Gemini latte critique invalid JSON (%s, attempt %d); auto-retrying", exc, attempt + 1)
                continue
            raise
    raise last_err or RuntimeError("拉花点评返回为空")


def call_openai_latte_critique(
    api_key: str,
    image_bytes: bytes,
    image_mime: str,
    meta: dict,
    *,
    model: str = DEFAULT_SOL_MODEL,
    endpoint: str = DEFAULT_ENDPOINT,
    timeout: int = 90,
    usage_out: dict | None = None,
) -> dict:
    b64 = base64.b64encode(image_bytes).decode("ascii")
    body = {
        "model": model,
        "reasoning": {"effort": "medium"},
        "max_output_tokens": 3500,
        "input": [
            {"role": "system", "content": LATTE_SYSTEM_PROMPT},
            {
                "role": "user",
                "content": [
                    {
                        "type": "input_text",
                        "text": "请仔细观察这张拉花照片并结合用户填写的目标/备注，给出严格、直白、可照着练的点评与下一步动作：\n"
                                + json.dumps(meta, ensure_ascii=False),
                    },
                    {"type": "input_image", "image_url": f"data:{image_mime};base64,{b64}"},
                ],
            },
        ],
        "text": {
            "format": {
                "type": "json_schema",
                "name": "latte_art_critique",
                "strict": True,
                "schema": LATTE_CRITIQUE_SCHEMA,
            }
        },
    }
    try:
        data = cache_media.https_post_json(
            endpoint, body,
            headers={"Authorization": "Bearer " + api_key, "Content-Type": "application/json"},
            timeout=timeout,
        )
    except urllib.error.HTTPError as e:
        raise RuntimeError(f"OpenAI HTTP {e.code}: {e.read().decode('utf-8', errors='replace')[:200]}") from None
    except Exception as e:
        raise RuntimeError(f"拉花点评请求失败: {e}") from None
    if usage_out is not None:
        usage_out.update(usage_ledger.parse_responses_usage(data))
        usage_out["_model"] = data.get("model", model)
    raw = "".join(
        part.get("text", "")
        for item in data.get("output", []) if item.get("type") == "message"
        for part in item.get("content", []) if part.get("type") in ("output_text", "text")
    )
    if not raw:
        raise RuntimeError("拉花点评返回为空")
    return _normalize_critique(json.loads(raw))


class LatteCoach:
    """Async Leon vision mentor for uploaded latte art photos."""

    def __init__(
        self,
        store,
        api_key: str | None = None,
        gemini_api_key: str | None = None,
        model: str = DEFAULT_GEMINI_MODEL,
        caller=None,
        max_per_day: int = MAX_RUNS_PER_DAY,
    ):
        self.store = store
        self.api_key = (api_key or "").strip()
        self.gemini_api_key = (gemini_api_key or "").strip()
        self.model = model
        self._custom_caller = caller
        self.caller = caller or (call_gemini_latte_critique if self.uses_gemini else call_openai_latte_critique)
        self.max_per_day = max_per_day
        self._lock = threading.Lock()
        self._inflight: set[int] = set()

    @property
    def uses_gemini(self) -> bool:
        return bool((self.model or "").lower().startswith("gemini-") and self.gemini_api_key)

    @property
    def enabled(self) -> bool:
        if self._custom_caller is not None:
            return True
        if (self.model or "").lower().startswith("gemini-"):
            return bool(self.gemini_api_key)
        return bool(self.api_key)

    def schedule(self, art_id: int) -> str:
        if not self.enabled:
            raise RuntimeError("拉花点评尚未启用")
        with self._lock:
            if art_id in self._inflight:
                return "pending"
            now = time.time_ns() // 1_000_000
            with closing(self.store.connect()) as db:
                row = db.execute("SELECT id, space_id FROM latte_arts WHERE id=?", (int(art_id),)).fetchone()
                if not row:
                    raise LookupError("latte art not found")
                _consume_daily_quota(db, self.max_per_day)
                spaces.consume_space_ai_quota(db, int(row["space_id"] or 0))
                with db:
                    db.execute(
                        "UPDATE latte_arts SET ai_status='pending', ai_error='', updated_ms=? WHERE id=?",
                        (now, int(art_id)),
                    )
            self._inflight.add(art_id)
        if hasattr(self.store, "bump"):
            self.store.bump()
        cache_media.AI_EXECUTOR.submit(self._run, int(art_id))
        return "started"

    def _run(self, art_id: int) -> None:
        t0 = time.perf_counter()
        usage_out: dict = {}
        try:
            with closing(self.store.connect()) as db:
                row = db.execute("SELECT * FROM latte_arts WHERE id=?", (art_id,)).fetchone()
                if not row:
                    return
                img_path, ext = resolve_latte_image_path(db, self.store.path, art_id)
                img_bytes = img_path.read_bytes()
                img_mime = cache_media.MIME_BY_EXT[ext]
                recent = [
                    {
                        "pattern": r["pattern"] or "",
                        "score": (json.loads(r["ai_json"] or "{}") or {}).get("overall_score"),
                        "focus": ((json.loads(r["ai_json"] or "{}") or {}).get("next_drill") or {}).get("focus", ""),
                    }
                    for r in db.execute(
                        "SELECT pattern, ai_json FROM latte_arts WHERE space_id=? AND id != ? AND ai_status='ready' ORDER BY id DESC LIMIT 3",
                        (int(row["space_id"] or 0), art_id),
                    ).fetchall()
                ]
            meta = {
                "author": row["author"] or "咖友",
                "target_pattern": row["pattern"] or "未指定",
                "title": row["title"] or "",
                "brewer_note": row["note"] or "",
                "recent_attempts": recent,
            }
            usage_out.clear()
            key = self.gemini_api_key if self.uses_gemini else self.api_key
            if self.caller in (call_gemini_latte_critique, call_openai_latte_critique):
                try:
                    critique = self.caller(key, img_bytes, img_mime, meta, model=self.model, usage_out=usage_out)
                except Exception as primary_err:
                    if self.caller is call_gemini_latte_critique and self.api_key:
                        logging.warning(
                            "Gemini latte critique failed for art %d (%s); auto-failing over to OpenAI",
                            art_id, primary_err,
                        )
                        if usage_out:
                            usage_ledger.record_usage(
                                self.store, feature="latte_critique", model=usage_out.get("_model", self.model),
                                effort="medium", ref_type="latte", ref_id=art_id, usage=dict(usage_out),
                                latency_ms=int((time.perf_counter() - t0) * 1000),
                                status="error", error=str(primary_err),
                            )
                        usage_out.clear()
                        critique = call_openai_latte_critique(
                            self.api_key, img_bytes, img_mime, meta, model=DEFAULT_SOL_MODEL, usage_out=usage_out,
                        )
                    else:
                        raise
            else:
                critique = _normalize_critique(self.caller(key, img_bytes, img_mime, meta, model=self.model))
            now = time.time_ns() // 1_000_000
            with closing(self.store.connect()) as db:
                with db:
                    next_pattern = row["pattern"] or critique.get("detected_pattern") or ""
                    db.execute(
                        """UPDATE latte_arts
                           SET ai_status='ready', ai_error='', ai_json=?, pattern=?, updated_ms=?
                           WHERE id=?""",
                        (json.dumps(critique, ensure_ascii=False), next_pattern[:24], now, art_id),
                    )
            if hasattr(self.store, "bump"):
                self.store.bump()
            usage_ledger.record_usage(
                self.store, feature="latte_critique", model=usage_out.get("_model", self.model),
                effort="medium", ref_type="latte", ref_id=art_id, usage=usage_out,
                latency_ms=int((time.perf_counter() - t0) * 1000), status="ok",
            )
        except Exception as e:
            logging.exception("Latte critique failed for art %d", art_id)
            now = time.time_ns() // 1_000_000
            with closing(self.store.connect()) as db:
                with db:
                    db.execute(
                        "UPDATE latte_arts SET ai_status='error', ai_error=?, updated_ms=? WHERE id=?",
                        (str(e)[:200], now, art_id),
                    )
            if hasattr(self.store, "bump"):
                self.store.bump()
            usage_ledger.record_usage(
                self.store, feature="latte_critique", model=usage_out.get("_model", self.model),
                effort="medium", ref_type="latte", ref_id=art_id,
                usage=dict(usage_out) if usage_out else None,
                latency_ms=int((time.perf_counter() - t0) * 1000), status="error", error=str(e),
            )
        finally:
            with self._lock:
                self._inflight.discard(art_id)


def handle_post(store, route: str, body, *, client_id: str, guest_profile: dict, latte_coach,
                space_id: int = 0, is_owner: bool = True) -> dict | None:
    """Dispatch POST /api/latte* routes; returns JSON payload or None if unmatched."""
    sid = int(space_id)
    if route == "/api/latte":
        spaces.require_operator(sid, is_owner, "仅吧主可以在此吧台上传拉花作品")
        if not isinstance(body, dict):
            raise ValueError("内容格式不正确")
        payload = dict(body)
        if guest_profile.get("custom"):
            payload["author"] = guest_profile["name"]
        elif not str(payload.get("author") or "").strip():
            payload["author"] = guest_profile.get("name") or "咖友"
        with closing(store.connect()) as db:
            art = create_latte_art(db, store.path, payload, client_id=client_id,
                                   default_author=guest_profile.get("name") or "咖友", space_id=sid)
        store.bump()
        if latte_coach and latte_coach.enabled and payload.get("analyze", True):
            try:
                latte_coach.schedule(art["id"])
            except PermissionError:
                pass
        with closing(store.connect()) as db:
            res = get_latte_art(db, art["id"], client_id=client_id, db_path=store.path, space_id=sid)
            res["_versions"] = store.current_versions(db, space_id=sid)
        return res

    m = RE_LATTE_ID.fullmatch(route)
    if m:
        art_id = int(m.group(1))
        with closing(store.connect()) as db:
            res = update_latte_art(db, art_id, body, client_id=client_id, db_path=store.path,
                                   space_id=sid, is_owner=is_owner)
            store.bump()
            res["_versions"] = store.current_versions(db, space_id=sid)
        return res

    m = RE_LATTE_REVIEW.fullmatch(route)
    if m:
        spaces.require_operator(sid, is_owner, "仅吧主可以触发拉花点评")
        art_id = int(m.group(1))
        if not latte_coach or not latte_coach.enabled:
            raise RuntimeError("拉花点评尚未启用")
        with closing(store.connect()) as db:
            get_latte_art(db, art_id, space_id=sid)
        latte_coach.schedule(art_id)
        with closing(store.connect()) as db:
            res = get_latte_art(db, art_id, client_id=client_id, db_path=store.path, space_id=sid)
            res["_versions"] = store.current_versions(db, space_id=sid)
        return res

    m = RE_LATTE_DELETE.fullmatch(route)
    if m:
        spaces.require_owner(sid, is_owner, "仅吧主可以删除拉花作品")
        art_id = int(m.group(1))
        with closing(store.connect()) as db:
            delete_latte_art(db, store.path, art_id, space_id=sid)
            store.bump()
            vers = store.current_versions(db, space_id=sid)
        return {"ok": True, "id": art_id, "_versions": vers}

    return None
