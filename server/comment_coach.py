"""Two-layer comment coach: gpt-6-luna triage (spam/taste/bed) -> gpt-6.2-sol -> gpt-image-2.6-sunburst + AI QA."""
import base64
import json
import logging
import os
import re
import threading
import time
import urllib.error
import urllib.parse
import uuid
from contextlib import closing
from pathlib import Path

from server import beans, cache_media, decisions, spaces, usage_ledger
from server.ai_review import (
    DEFAULT_ENDPOINT,
    DEFAULT_GEMINI_ENDPOINT,
    DEFAULT_GEMINI_MODEL,
    DEFAULT_SOL_MODEL,
    LEON_PERSONA,
    MAX_RUNS_PER_DAY,
    _consume_daily_quota,
    _today_cn,
    build_prompt_payload,
    read_review,
)
from server.bean_art import DEFAULT_IMAGE_MODEL, _detect_ext
from server.decisions import DEFAULT_DECISION_MODEL

IMAGE_EDIT_ENDPOINT = "https://api.openai.com/v1/images/edits"
GUIDE_STALE_PENDING_MS = 240_000

COMMENT_REPLY_SCHEMA = {
    "type": "object",
    "properties": {
        "reply": {"type": "string"},
        "is_coffee_bed": {"type": "boolean"},
        "grind_assessment": {"type": "string"},
        "guide_caption": {"type": "string"},
        "guide_edit_prompt": {"type": "string"},
        "should_update_bean_recipe": {"type": "boolean"},
        "evolution_note": {"type": "string"},
        "evolved_recipe": {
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
        "reply", "is_coffee_bed", "grind_assessment", "guide_caption", "guide_edit_prompt",
        "should_update_bean_recipe", "evolution_note", "evolved_recipe",
    ],
    "additionalProperties": False,
}

COMMENT_COACH_SYSTEM = LEON_PERSONA + """

现在你在「品鉴记录」评论区跟刚喝完这壶的咖友聊天（前置决策模型已完成初步分诊 triage）。
输入里给了你两份连续记忆：
- `leon_main_review`：你刚才在页面上方主卡片给这壶开的建议；
- `prior_dialogue`：你和咖友在这壶下面刚刚聊过的多轮记录（含谁说了什么、你回了什么）。

请完成以下任务：
1. 务必顺着 `prior_dialogue` 与 `leon_main_review` 自然往下接话，像吧台边继续聊天一样直接回应咖友的新感受、追问或反驳；不要机械重复自己上一轮刚说过的话，也不要假装第一次见到对方；**尊重咖友偏好的冲煮流派与段数（比如三段、五段、十段法、一刀流），沿着他的冲法帮他调流速、水温、停顿或粗细倾向**，不强行劝改成三段法；结合实际曲线和附带的照片给顺手能落地的建议。
2. 当附带了照片时，**务必认真观察照片内容并在 reply 中先直指问题、再给明确可执行改法，严禁一味夸奖敷衍**（不限于粉床——若是滤杯结构/肋骨、滤纸贴合、研磨颗粒粗细、手冲壶嘴、咖啡液色泽等冲煮器具或状态照，也要结合器材特性与本杯曲线指出最值钱的改进点）：
   - 当照片是冲煮后的俯拍粉层照或干/湿磨粉照时：**必须从画面颗粒粗细、均匀度和表层细粉糊感反推出本杯研磨状态**，写入 `grind_assessment`（4–16 字极简中文结论，如「偏细 · 表层细粉偏多」「中细均匀」「略偏粗 · 颗粒偏散」「中粗 · 粗细不均」，将自动反哺写入本杯冲煮参数供下杯对照）；非粉床/磨粉照无法判断时返回空字符串 ""。
   - 当照片是冲煮后的俯拍粉层照时：**严禁只说「粉床很平整很干净，继续保持」**！必须逐项细查画面——滤纸壁哪个方位挂粉偏高、表层有没有发亮糊状细粉层、中心或边缘有没有微凹坑/斜坡/冲刷沟槽、颗粒分布均不均匀。reply 必须按「**画面最明显的 1–2 个扣分/待优化点（说清具体方位和成因） → 下一壶明确只改哪一件事（写清哪一段、壶嘴多高、绕圈范围/中心注水比例、水流快慢或停顿秒数）**」来写，让对方看完立刻知道下杯手怎么动；哪怕粉床整体平整，也要结合表层细粉厚度与本杯流速/时长，明确给出能把甜感或干净度再拉高半档的单一优化动作。
   - 若为俯拍粉层照且 triage.needs_pour_guide 为 true（有任何挂壁、偏流、凹坑、倾斜或细粉淤积等可优化处）：设 is_coffee_bed=true，输出简洁中文 guide_caption（10-24 字，点明问题+改法，如「右壁挂粉偏高 · 收窄内圈稳流螺旋注水」），并输出 80-150 词英文 guide_edit_prompt（要求保留原粉层照片完全真实不变，仅在原图上方叠画极简清晰的手冲教学箭头：用柔和橙红虚线圈标出问题区域，用鲜明森林绿 #2f7a4d 带暖白外描边的螺旋/中心注水方向箭头与极小数字圆标 1、2、3 标出下杯建议路径，严禁任何文字单词与水印）。
   - 若照片是滤杯、器具、磨粉、成品杯等非粉床照，或确无方位瑕疵可画箭头：设 is_coffee_bed=false（非粉床照）或 true（平整粉床不画图），guide_caption 与 guide_edit_prompt 均返回空字符串 ""，reply 依然必须给出明确的下一壶优化抓手，不得只夸不改。
3. 禁止使用任何 emoji，全中文输出（除 guide_edit_prompt 用英文）；reply 70-180 字，干货优先，绝不要求记研磨刻度数字。
4. should_update_bean_recipe：仅当 context 存在 bean_card 且包含明确味觉反馈或粉层/器材调优结论（非纯闲聊追问）时设为 true；否则 false。"""


def comment_media_dir(db_path: str) -> Path:
    d = Path(db_path).parent / "comments"
    d.mkdir(parents=True, exist_ok=True)
    return d


def save_comment_media(db_path: str, comment_id: int, raw: bytes, ext: str, suffix: str = "") -> None:
    d = comment_media_dir(db_path)
    for old_ext in ("jpg", "png", "webp"):
        old = d / f"comment-{int(comment_id)}{suffix}.{old_ext}"
        if old_ext != ext and old.exists():
            old.unlink(missing_ok=True)
    target = d / f"comment-{int(comment_id)}{suffix}.{ext}"
    tmp = d / f".comment-{int(comment_id)}{suffix}.{ext}.tmp"
    tmp.write_bytes(raw)
    os.replace(tmp, target)
    cache_media.DEFAULT_MEDIA_CACHE.invalidate_file(target)


def resolve_comment_media_path(db, db_path: str, comment_id: int, kind: str = "image", *,
                               space_id: int | None = None) -> tuple[Path, str]:
    col = "guide_ext" if kind == "guide" else "image_ext"
    suffix = "-guide" if kind == "guide" else ""
    if space_id is None:
        row = db.execute(f"SELECT {col} FROM brew_comments WHERE id=?", (comment_id,)).fetchone()
    else:
        row = db.execute(
            f"SELECT c.{col} FROM brew_comments c JOIN brews b ON b.id=c.brew_id WHERE c.id=? AND b.space_id=?",
            (comment_id, int(space_id)),
        ).fetchone()
    if not row or not row[col]:
        raise LookupError("media not found")
    ext = row[col]
    if ext not in ("jpg", "png", "webp"):
        raise LookupError("media not found")
    path = comment_media_dir(db_path) / f"comment-{int(comment_id)}{suffix}.{ext}"
    if not path.is_file():
        raise LookupError("media not found")
    return path, ext


def read_comment_media(db, db_path: str, comment_id: int, kind: str = "image") -> tuple[bytes, str]:
    path, ext = resolve_comment_media_path(db, db_path, comment_id, kind=kind)
    mime = {"jpg": "image/jpeg", "png": "image/png", "webp": "image/webp"}[ext]
    return path.read_bytes(), mime


def call_openai_comment_diagnosis(
    api_key: str,
    payload_ctx: dict,
    image_bytes: bytes | None = None,
    image_mime: str | None = None,
    model: str = DEFAULT_SOL_MODEL,
    effort: str = "low",
    endpoint: str = DEFAULT_ENDPOINT,
    timeout: int = 90,
    usage_out: dict | None = None,
) -> dict:
    user_parts = [{
        "type": "input_text",
        "text": "请结合本杯曲线与前置分诊结果快速回复这位咖友；若需绘制粉层注水方向图则同时给出精简标注指令：\n"
                + json.dumps(payload_ctx, ensure_ascii=False),
    }]
    if image_bytes and image_mime:
        b64 = base64.b64encode(image_bytes).decode("ascii")
        user_parts.append({"type": "input_image", "image_url": f"data:{image_mime};base64,{b64}"})
    eff = "medium" if (image_bytes and effort == "low") else effort
    body = {
        "model": model,
        "reasoning": {"effort": eff},
        "max_output_tokens": 3500,
        "input": [
            {"role": "system", "content": COMMENT_COACH_SYSTEM},
            {"role": "user", "content": user_parts},
        ],
        "text": {
            "format": {
                "type": "json_schema",
                "name": "comment_coach_reply",
                "strict": True,
                "schema": COMMENT_REPLY_SCHEMA,
            }
        },
    }
    try:
        data = cache_media.https_post_json(
            endpoint,
            body,
            headers={"Authorization": "Bearer " + api_key, "Content-Type": "application/json"},
            timeout=timeout,
        )
    except urllib.error.HTTPError as e:
        raise RuntimeError(f"OpenAI HTTP {e.code}: {e.read().decode('utf-8', errors='replace')[:220]}") from None
    except Exception as e:
        raise RuntimeError(f"教练回复请求失败: {e}") from None
    if usage_out is not None:
        usage_out.update(usage_ledger.parse_responses_usage(data))
        usage_out["_model"] = data.get("model", model)
    raw = "".join(
        part.get("text", "")
        for item in data.get("output", []) if item.get("type") == "message"
        for part in item.get("content", []) if part.get("type") in ("output_text", "text")
    )
    if not raw:
        raise RuntimeError("教练回复为空")
    return json.loads(raw)


def _extract_json_obj(raw: str) -> dict:
    """Parse a JSON object from model output, recovering from code fences, prose wrappers, and trailing commas."""
    text = (raw or "").strip()
    if text.startswith("```"):
        text = text.split("\n", 1)[-1].rsplit("```", 1)[0].strip()
    try:
        parsed = json.loads(text)
        if isinstance(parsed, dict):
            return parsed
    except json.JSONDecodeError as orig_exc:
        start = text.find("{")
        end = text.rfind("}")
        if start != -1 and end > start:
            candidate = text[start : end + 1]
            repaired = re.sub(r",(\s*[}\]])", r"\1", candidate)
            try:
                parsed = json.loads(repaired)
                if isinstance(parsed, dict):
                    return parsed
            except json.JSONDecodeError:
                pass
        raise orig_exc
    raise json.JSONDecodeError("Expected JSON object", text, 0)


def _step_down_thinking(level: str, attempt: int) -> str:
    order = ("HIGH", "MEDIUM", "LOW", "MINIMAL")
    idx = order.index(level) if level in order else 2
    return order[min(len(order) - 1, idx + attempt)]


def call_gemini_comment_diagnosis(
    api_key: str,
    payload_ctx: dict,
    image_bytes: bytes | None = None,
    image_mime: str | None = None,
    model: str = DEFAULT_GEMINI_MODEL,
    effort: str = "low",
    endpoint_tpl: str = DEFAULT_GEMINI_ENDPOINT,
    timeout: int = 90,
    usage_out: dict | None = None,
) -> dict:
    """Call Gemini 4 Neon (LOW for fast chat, MEDIUM with bed photo) in Leon's unified persona."""
    parts: list[dict] = [{
        "text": "请以 Leon 身份顺着这杯之前的对话记录回复咖友的新留言；若附带需标箭头的粉层照片，同时给出精简标注指令：\n"
                + json.dumps(payload_ctx, ensure_ascii=False),
    }]
    if image_bytes and image_mime:
        parts.append({
            "inlineData": {
                "mimeType": image_mime,
                "data": base64.b64encode(image_bytes).decode("ascii"),
            }
        })
    level = "MEDIUM" if (image_bytes and effort == "low") else (effort or "low").upper()
    if level not in ("MINIMAL", "LOW", "MEDIUM", "HIGH"):
        level = "LOW"
    body = {
        "systemInstruction": {"parts": [{"text": COMMENT_COACH_SYSTEM}]},
        "contents": [{"role": "user", "parts": parts}],
        "generationConfig": {
            "responseMimeType": "application/json",
            "responseJsonSchema": COMMENT_REPLY_SCHEMA,
            "thinkingConfig": {"thinkingLevel": level},
            "maxOutputTokens": 8192,
            "temperature": 0.65,
        },
    }
    base_url = endpoint_tpl.format(model=urllib.parse.quote(model, safe=""))
    sep = "&" if "?" in base_url else "?"
    url = f"{base_url}{sep}key={urllib.parse.quote(api_key, safe='')}"
    last_err: Exception | None = None
    for attempt in range(3):
        cur_level = _step_down_thinking(level, attempt)
        req_body = body if cur_level == level else {
            **body,
            "generationConfig": {**body["generationConfig"], "thinkingConfig": {"thinkingLevel": cur_level}},
        }
        try:
            data = cache_media.https_post_json(
                url,
                req_body,
                headers={"Content-Type": "application/json"},
                timeout=timeout,
                ensure_ascii=False,
            )
        except urllib.error.HTTPError as e:
            detail = e.read().decode("utf-8", errors="replace")[:220]
            last_err = RuntimeError(f"Gemini HTTP {e.code}: {detail}")
            if e.code in (408, 429, 500, 502, 503, 504) and attempt < 2:
                logging.warning("Gemini comment coach transient HTTP %d (attempt %d); auto-retrying", e.code, attempt + 1)
                time.sleep(0.8 * (attempt + 1))
                continue
            raise last_err from None
        except Exception as e:
            last_err = RuntimeError(f"Leon 回复请求失败: {type(e).__name__}")
            if attempt < 2:
                logging.warning("Gemini comment coach network error (%s, attempt %d); auto-retrying", type(e).__name__, attempt + 1)
                time.sleep(0.8 * (attempt + 1))
                continue
            raise last_err from None
        if usage_out is not None:
            usage_out.update(usage_ledger.parse_gemini_usage(data))
            usage_out["_model"] = str(data.get("modelVersion") or model)
        cands = data.get("candidates") or []
        finish_reason = str(cands[0].get("finishReason") or "") if cands and isinstance(cands[0], dict) else ""
        if finish_reason and finish_reason != "STOP":
            logging.warning("Gemini comment coach non-STOP finishReason=%s (attempt %d, level=%s)", finish_reason, attempt + 1, cur_level)
        cparts = (cands[0].get("content") or {}).get("parts") or [] if cands else []
        raw = "".join(
            str(p.get("text") or "")
            for p in cparts
            if isinstance(p, dict) and not p.get("thought") and p.get("text")
        ).strip()
        if not raw:
            last_err = RuntimeError(f"Leon 回复为空 ({finish_reason or 'empty'})")
            if attempt < 2:
                logging.warning("Gemini comment coach returned empty text (attempt %d); auto-retrying", attempt + 1)
                continue
            raise last_err
        try:
            return _extract_json_obj(raw)
        except json.JSONDecodeError as exc:
            last_err = exc
            if attempt < 2:
                logging.warning("Gemini comment coach returned invalid JSON (%s, finishReason=%s, attempt %d); auto-retrying",
                                exc, finish_reason or "unknown", attempt + 1)
                continue
            raise
    raise last_err or RuntimeError("Leon 回复为空")


def _encode_multipart(fields: list[tuple[str, str]], files: list[tuple[str, str, str, bytes]]) -> tuple[bytes, str]:
    boundary = f"----FenbeiBoundary{uuid.uuid4().hex}"
    chunks: list[bytes] = []
    for name, val in fields:
        chunks.append(f"--{boundary}\r\nContent-Disposition: form-data; name=\"{name}\"\r\n\r\n{val}\r\n".encode("utf-8"))
    for name, filename, mime, data in files:
        head = (
            f"--{boundary}\r\n"
            f"Content-Disposition: form-data; name=\"{name}\"; filename=\"{filename}\"\r\n"
            f"Content-Type: {mime}\r\n\r\n"
        ).encode("utf-8")
        chunks.append(head + data + b"\r\n")
    chunks.append(f"--{boundary}--\r\n".encode("utf-8"))
    return b"".join(chunks), f"multipart/form-data; boundary={boundary}"


def call_openai_edit_pour_guide(
    api_key: str,
    image_bytes: bytes,
    image_mime: str,
    prompt: str,
    model: str = DEFAULT_IMAGE_MODEL,
    quality: str = "medium",
    output_format: str = "webp",
    endpoint: str = IMAGE_EDIT_ENDPOINT,
    timeout: int = 150,
    usage_out: dict | None = None,
) -> tuple[bytes, str]:
    ext_map = {"image/jpeg": "jpg", "image/png": "png", "image/webp": "webp"}
    in_ext = ext_map.get(image_mime, "jpg")
    body, content_type = _encode_multipart(
        [("model", model), ("prompt", prompt), ("quality", quality), ("output_format", output_format)],
        [("image", f"coffee-bed.{in_ext}", image_mime, image_bytes)],
    )
    try:
        raw_resp = cache_media.https_post(
            endpoint,
            body,
            headers={"Authorization": "Bearer " + api_key, "Content-Type": content_type},
            timeout=timeout,
        )
        data = json.loads(raw_resp.decode("utf-8"))
    except urllib.error.HTTPError as e:
        raise RuntimeError(f"方向图绘制 HTTP {e.code}: {e.read().decode('utf-8', errors='replace')[:220]}") from None
    except Exception as e:
        raise RuntimeError(f"方向图绘制失败: {e}") from None
    if usage_out is not None:
        usage_out.update(usage_ledger.parse_image_usage(data))
        usage_out["_model"] = data.get("model", model)
    items = data.get("data") or []
    b64 = items[0].get("b64_json") if items and isinstance(items[0], dict) else ""
    if not b64:
        raise RuntimeError("方向图接口未返回图片")
    raw = base64.b64decode(b64)
    return raw, _detect_ext(raw)


class CommentCoach:
    """Async two-layer comment coach: gpt-6-luna triage -> Leon (Gemini 4 Neon / Sol) -> image edit + QA."""

    def __init__(self, store, api_key: str | None = None, model: str = DEFAULT_SOL_MODEL,
                 decision_model: str = DEFAULT_DECISION_MODEL, image_model: str = DEFAULT_IMAGE_MODEL,
                 triage_caller=None, caller=None, edit_caller=None, qa_caller=None,
                 freshness_caller=None, max_per_day: int = MAX_RUNS_PER_DAY,
                 gemini_api_key: str | None = None):
        self.store = store
        self.api_key = (api_key or "").strip()
        self.gemini_api_key = (gemini_api_key or "").strip()
        self.model = model
        self.decision_model = decision_model
        self.image_model = image_model
        self._custom_caller = caller
        self.triage_caller = triage_caller or (decisions.triage_comment if self.api_key else None)
        self.caller = caller or (call_gemini_comment_diagnosis if self.uses_gemini else call_openai_comment_diagnosis)
        self.edit_caller = edit_caller or call_openai_edit_pour_guide
        self.qa_caller = qa_caller or (decisions.qa_generated_image if edit_caller is None and self.api_key else None)
        self.freshness_caller = freshness_caller or (decisions.assess_bean_freshness if caller is None and self.api_key else None)
        self.max_per_day = max_per_day
        self._lock = threading.Lock()
        self._inflight: set[int] = set()
        self._retry_counts: dict[int, int] = {}
        self.retry_delays = (8.0, 20.0)

    @property
    def uses_gemini(self) -> bool:
        return bool((self.model or "").lower().startswith("gemini-") and self.gemini_api_key)

    @property
    def enabled(self) -> bool:
        if (self.model or "").lower().startswith("gemini-"):
            return bool(self.gemini_api_key) or bool(self._custom_caller and self.api_key)
        return bool(self.api_key)

    def schedule(self, brew_id: int, comment_id: int) -> str:
        if not self.enabled:
            raise RuntimeError("AI 教练回复尚未启用")
        with self._lock:
            if comment_id in self._inflight:
                return "pending"
            now = time.time_ns() // 1_000_000
            with closing(self.store.connect()) as db:
                row = db.execute(
                    "SELECT c.id, b.space_id FROM brew_comments c JOIN brews b ON b.id=c.brew_id WHERE c.id=? AND c.brew_id=?",
                    (comment_id, brew_id),
                ).fetchone()
                if not row:
                    raise LookupError("comment not found")
                _consume_daily_quota(db, self.max_per_day)
                spaces.consume_space_ai_quota(db, int(row["space_id"] or 0))
                with db:
                    db.execute("UPDATE brew_comments SET ai_reply_status='pending', ai_reply_ms=? WHERE id=?",
                               (now, comment_id))
            self._inflight.add(comment_id)

        if hasattr(self.store, "bump"):
            self.store.bump()
        cache_media.AI_EXECUTOR.submit(self._run, brew_id, comment_id)
        return "started"

    def _refresh_freshness(self, matched_bean_id: int) -> None:
        try:
            with closing(self.store.connect()) as db:
                binfo = beans.get_bean(db, matched_bean_id)
                recent_c = [r["content"] for r in db.execute(
                    "SELECT c.content FROM brew_comments c JOIN brews b ON b.id=c.brew_id WHERE b.bean_id=? ORDER BY c.id DESC LIMIT 6",
                    (matched_bean_id,),
                )]
            if binfo.get("roast_date") or len(recent_c) >= 2:
                stage = self.freshness_caller(
                    self.api_key,
                    {"today": _today_cn(), "roast_date": binfo.get("roast_date"), "roast_level": binfo.get("roast_level"),
                     "brew_count": binfo.get("brew_count"), "recent_tasting": recent_c},
                    store=self.store, bean_id=matched_bean_id,
                )
                if stage:
                    with closing(self.store.connect()) as db:
                        with db:
                            db.execute("UPDATE beans SET freshness_stage=?, updated_ms=? WHERE id=? AND roast_date=?",
                                       (stage, time.time_ns() // 1_000_000, matched_bean_id, binfo["roast_date"]))
                    if hasattr(self.store, "bump"):
                        self.store.bump()
        except Exception as fe:
            logging.warning("Comment bean freshness update skipped: %s", fe)

    def _run(self, brew_id: int, comment_id: int) -> None:
        img_bytes, img_mime = None, None
        t_reply = time.perf_counter()
        u_rep: dict = {}
        try:
            with closing(self.store.connect()) as db:
                ctx = build_prompt_payload(db, brew_id, include_history=False)
                crow = db.execute("SELECT parent_id, author, content, image_ext, sensory_json FROM brew_comments WHERE id=?", (comment_id,)).fetchone()
                if not crow:
                    return
                parent_id = crow["parent_id"]
                if crow["image_ext"]:
                    img_bytes, img_mime = read_comment_media(db, self.store.path, comment_id, "image")
                matched_bean_id = None
                brow = db.execute("SELECT bean_id, bean, space_id FROM brews WHERE id=?", (brew_id,)).fetchone()
                if brow and brow["bean_id"]:
                    matched_bean_id = int(brow["bean_id"])
                elif brow and brow["bean"]:
                    hit = db.execute("SELECT id FROM beans WHERE space_id=? AND LOWER(TRIM(name))=LOWER(TRIM(?)) ORDER BY active DESC, id DESC LIMIT 1",
                                     (int(brow["space_id"] or 0), brow["bean"])).fetchone()
                    if hit:
                        matched_bean_id = int(hit["id"])
                if matched_bean_id and not ctx["current_brew"].get("bean_card"):
                    bc = beans.get_bean(db, matched_bean_id)
                    ctx["current_brew"]["bean_card"] = {
                        "name": bc["name"], "origin": bc["origin"], "process": bc["process"],
                        "roast_level": bc["roast_level"], "flavor_notes": bc["notes"],
                        "starter_recipe": bc["recipe"],
                    }
                if parent_id:
                    prior_rows = db.execute(
                        "SELECT author, content, image_ext, ai_reply FROM brew_comments "
                        "WHERE brew_id=? AND (id=? OR (parent_id=? AND id<?)) ORDER BY id ASC",
                        (brew_id, parent_id, parent_id, comment_id),
                    ).fetchall()
                else:
                    prior_rows = db.execute(
                        "SELECT author, content, image_ext, ai_reply FROM brew_comments "
                        "WHERE brew_id=? AND id<? ORDER BY id ASC",
                        (brew_id, comment_id),
                    ).fetchall()
                prior_dialogue = [
                    {
                        "author": r["author"] or "咖友",
                        "said": r["content"] or ("（上传了照片）" if r["image_ext"] else ""),
                        "leon_replied": r["ai_reply"] or "",
                    }
                    for r in prior_rows[-14:]
                ]
                rv = read_review(db, brew_id)
                leon_main_review = None
                if rv and rv.get("status") == "ready":
                    nr = rv.get("next_recipe") or {}
                    leon_main_review = {
                        "summary": rv.get("summary") or "",
                        "next_focus": nr.get("focus") or "",
                        "next_params": nr.get("params") or "",
                    }

            # Layer 1 (Scenario 3 + Bed Gate): gpt-6-luna spam/injection + taste_tag + bed triage in ONE call.
            triage = None
            t_tri = time.perf_counter()
            if self.triage_caller and (self.api_key or self.triage_caller is not decisions.triage_comment):
                try:
                    if self.triage_caller is decisions.triage_comment:
                        triage = self.triage_caller(
                            self.api_key, crow["content"] or "", image_bytes=img_bytes, image_mime=img_mime,
                            store=self.store, comment_id=comment_id, model=self.decision_model,
                        )
                    else:
                        triage = self.triage_caller(
                            self.api_key, crow["content"] or "", image_bytes=img_bytes, image_mime=img_mime,
                            model=self.decision_model,
                        )
                        usage_ledger.record_usage(
                            self.store, feature="comment_triage", model=self.decision_model,
                            ref_type="comment", ref_id=comment_id,
                            latency_ms=int((time.perf_counter() - t_tri) * 1000), status="ok",
                        )
                except Exception as te:
                    logging.warning("gpt-6-luna triage fallback for comment %d: %s", comment_id, te)

            if triage:
                taste_tag = triage.get("taste_tag", "")
                if taste_tag and taste_tag != "neutral":
                    with closing(self.store.connect()) as db:
                        with db:
                            db.execute("UPDATE brew_comments SET taste_tag=? WHERE id=?", (taste_tag, comment_id))
                if triage.get("is_spam"):
                    now = time.time_ns() // 1_000_000
                    with closing(self.store.connect()) as db:
                        with db:
                            db.execute("UPDATE brew_comments SET ai_reply_status='idle', ai_reply_ms=? WHERE id=?",
                                       (now, comment_id))
                    if hasattr(self.store, "bump"):
                        self.store.bump()
                    logging.info("Blocked spam/injection comment %d from triggering Layer 2 AI", comment_id)
                    return

            has_img = bool(img_bytes and img_mime)
            needs_guide_gate = bool(has_img and (triage is None or triage.get("needs_pour_guide")))
            from server import sensory as sensory_mod
            sens_text = sensory_mod.format_for_coach(sensory_mod.parse_sensory(crow["sensory_json"] if "sensory_json" in crow.keys() else ""))
            payload = {
                "new_comment": {
                    "author": crow["author"] or "咖友",
                    "content": crow["content"] or (f"（感官打卡：{sens_text}）" if sens_text else "（仅上传了冲煮相关照片）"),
                    "sensory": sens_text,
                    "has_photo": has_img,
                    "in_thread": bool(parent_id),
                },
                "prior_dialogue": prior_dialogue,
                "leon_main_review": leon_main_review,
                "triage": triage,
                "current_brew": {
                    k: ctx["current_brew"][k]
                    for k in ("bean", "bean_card", "dose_g", "temp_c", "ratio", "notes", "curve_stats", "pour_phases")
                },
            }

            t_reply = time.perf_counter()
            u_rep.clear()
            reply_key = self.gemini_api_key if self.uses_gemini else self.api_key
            if self.caller in (call_openai_comment_diagnosis, call_gemini_comment_diagnosis):
                try:
                    res = self.caller(
                        reply_key, payload,
                        image_bytes=img_bytes if has_img else None,
                        image_mime=img_mime if has_img else None,
                        model=self.model, usage_out=u_rep,
                    )
                except Exception as primary_err:
                    if self.caller is call_gemini_comment_diagnosis and self.api_key:
                        logging.warning(
                            "Gemini comment coach failed after retries for comment %d (%s); auto-failing over to OpenAI",
                            comment_id, primary_err,
                        )
                        if u_rep:
                            usage_ledger.record_usage(
                                self.store, feature="comment_reply", model=u_rep.get("_model", self.model),
                                ref_type="comment", ref_id=comment_id, usage=dict(u_rep),
                                latency_ms=int((time.perf_counter() - t_reply) * 1000),
                                status="error", error=str(primary_err),
                            )
                        u_rep.clear()
                        res = call_openai_comment_diagnosis(
                            self.api_key, payload,
                            image_bytes=img_bytes if has_img else None,
                            image_mime=img_mime if has_img else None,
                            model=DEFAULT_SOL_MODEL, usage_out=u_rep,
                        )
                    else:
                        raise
            else:
                res = self.caller(
                    reply_key, payload,
                    image_bytes=img_bytes if has_img else None,
                    image_mime=img_mime if has_img else None,
                    model=self.model,
                )
            reply_lat = int((time.perf_counter() - t_reply) * 1000)

            reply = str(res.get("reply", "")).strip()[:600]
            if not reply:
                raise RuntimeError("教练回复为空")
            grind_eval = str(res.get("grind_assessment", "")).strip()[:40] if has_img else ""
            allow_guide = needs_guide_gate and bool(res.get("is_coffee_bed"))
            edit_prompt = str(res.get("guide_edit_prompt", "")).strip() if allow_guide else ""
            caption = str(res.get("guide_caption", "")).strip()[:80] if allow_guide else ""
            will_draw = bool(allow_guide and edit_prompt)
            allow_evolve = bool(matched_bean_id and res.get("should_update_bean_recipe") and (triage is None or triage.get("has_taste_feedback", True)))

            now = time.time_ns() // 1_000_000
            with closing(self.store.connect()) as db:
                with db:
                    db.execute(
                        """UPDATE brew_comments
                           SET ai_reply=?, ai_reply_status='ready', ai_reply_ms=?,
                               guide_status=?, guide_caption=?, guide_error='', grind_eval=?
                           WHERE id=?""",
                        (reply, now, "pending" if will_draw else "idle", caption, grind_eval, comment_id),
                    )
                    if grind_eval:
                        db.execute(
                            "UPDATE brews SET grind_eval=?, grind_source='bed_photo' WHERE id=?",
                            (grind_eval, brew_id),
                        )
                    if allow_evolve:
                        rec = res.get("evolved_recipe") or {}
                        steps = [str(s).strip() for s in rec.get("steps", []) if str(s).strip()][:12]
                        if steps:
                            clean_rec = {
                                "dose_g": rec.get("dose_g") or 15,
                                "water_g": rec.get("water_g") or 240,
                                "ratio": str(rec.get("ratio", "")).strip(),
                                "temp_c": str(rec.get("temp_c", "")).strip(),
                                "grind": str(rec.get("grind", "")).strip(),
                                "target_time": str(rec.get("target_time", "")).strip(),
                                "steps": steps,
                                "tip": str(rec.get("tip", "")).strip()[:120],
                            }
                            note = str(res.get("evolution_note", "")).strip()[:120] or f"结合 {crow['author'] or '咖友'} 品鉴优化"
                            db.execute(
                                "UPDATE beans SET recipe_json=?, recipe_note=?, updated_ms=? WHERE id=?",
                                (json.dumps(clean_rec, ensure_ascii=False), note, now, matched_bean_id),
                            )
            if hasattr(self.store, "bump"):
                self.store.bump()
            usage_ledger.record_usage(
                self.store, feature="comment_reply", model=u_rep.get("_model", self.model),
                effort="medium" if has_img else "low", ref_type="comment", ref_id=comment_id,
                usage=u_rep, latency_ms=reply_lat, status="ok",
            )

            # Scenario 5: Refresh bean freshness stage; parallelize when guide drawing is queued.
            freshness_fut = None
            if self.freshness_caller and matched_bean_id:
                if will_draw:
                    freshness_fut = cache_media.AI_EXECUTOR.submit(self._refresh_freshness, matched_bean_id)
                else:
                    self._refresh_freshness(matched_bean_id)

            if will_draw:
                t_draw = time.perf_counter()
                u_draw: dict = {}
                draw_usages: list[dict] = []
                try:
                    last_draw_err: Exception | None = None
                    for draw_try in range(2):
                        try:
                            u_draw = {}
                            if self.edit_caller is call_openai_edit_pour_guide:
                                raw_guide, g_ext = self.edit_caller(
                                    self.api_key, img_bytes, img_mime, edit_prompt,
                                    model=self.image_model, usage_out=u_draw,
                                )
                            else:
                                raw_guide, g_ext = self.edit_caller(
                                    self.api_key, img_bytes, img_mime, edit_prompt, model=self.image_model,
                                )
                            last_draw_err = None
                            break
                        except Exception as de:
                            last_draw_err = de
                            if draw_try == 0:
                                logging.warning("Pour guide draw attempt 1 failed for comment %d (%s); auto-retrying", comment_id, de)
                                time.sleep(1.0)
                    if last_draw_err is not None:
                        raise last_draw_err
                    draw_usages.append({
                        "model": u_draw.get("_model", self.image_model),
                        "usage": u_draw, "latency_ms": int((time.perf_counter() - t_draw) * 1000),
                    })
                    # Scenario 4: gpt-6-luna AI QA check; retry once if garbled text or missing arrows.
                    if self.qa_caller:
                        try:
                            mime_map = {"webp": "image/webp", "png": "image/png", "jpg": "image/jpeg"}
                            qa = self.qa_caller(
                                self.api_key, raw_guide, mime_map.get(g_ext, "image/webp"), "bed_guide",
                                store=self.store, ref_type="comment", ref_id=comment_id,
                            )
                            if not qa.get("passed", True):
                                retry_p = edit_prompt + " CRITICAL: preserve the real coffee bed photo, draw bold crisp green directional spiral arrows ONLY, zero text words."
                                t_d2 = time.perf_counter()
                                u_d2: dict = {}
                                if self.edit_caller is call_openai_edit_pour_guide:
                                    raw_guide, g_ext = self.edit_caller(
                                        self.api_key, img_bytes, img_mime, retry_p,
                                        model=self.image_model, usage_out=u_d2,
                                    )
                                else:
                                    raw_guide, g_ext = self.edit_caller(
                                        self.api_key, img_bytes, img_mime, retry_p, model=self.image_model,
                                    )
                                draw_usages.append({
                                    "model": u_d2.get("_model", self.image_model),
                                    "usage": u_d2, "latency_ms": int((time.perf_counter() - t_d2) * 1000),
                                })
                        except Exception as qae:
                            logging.warning("Bed guide QA skipped for comment %d: %s", comment_id, qae)
                    raw_guide, g_ext = beans.optimize_image_bytes(raw_guide, g_ext, target_ext="webp", max_side=1024, quality=82)
                    save_comment_media(self.store.path, comment_id, raw_guide, g_ext, suffix="-guide")
                    done_ms = time.time_ns() // 1_000_000
                    with closing(self.store.connect()) as db:
                        with db:
                            db.execute(
                                "UPDATE brew_comments SET guide_ext=?, guide_status='ready', guide_error='', ai_reply_ms=? WHERE id=?",
                                (g_ext, done_ms, comment_id),
                            )
                    if hasattr(self.store, "bump"):
                        self.store.bump()
                    for du in draw_usages:
                        usage_ledger.record_usage(
                            self.store, feature="bed_guide_draw", model=du["model"],
                            effort="medium", ref_type="comment", ref_id=comment_id,
                            usage=du["usage"], latency_ms=du["latency_ms"], status="ok",
                        )
                    logging.info("Pour-direction guide ready for comment %d (%s, %d bytes)", comment_id, g_ext, len(raw_guide))
                except Exception as ge:
                    logging.exception("Pour-direction guide failed for comment %d", comment_id)
                    fail_ms = time.time_ns() // 1_000_000
                    with closing(self.store.connect()) as db:
                        with db:
                            db.execute(
                                "UPDATE brew_comments SET guide_status='error', guide_error=?, ai_reply_ms=? WHERE id=?",
                                (str(ge)[:200], fail_ms, comment_id),
                            )
                    if hasattr(self.store, "bump"):
                        self.store.bump()
                    usage_ledger.record_usage(
                        self.store, feature="bed_guide_draw", model=self.image_model,
                        effort="medium", ref_type="comment", ref_id=comment_id,
                        latency_ms=int((time.perf_counter() - t_draw) * 1000), status="error", error=str(ge),
                    )
            if freshness_fut is not None:
                try:
                    freshness_fut.result(timeout=15)
                except Exception:
                    pass
            with self._lock:
                self._retry_counts.pop(comment_id, None)
        except Exception as e:
            logging.exception("Comment coach failed for brew %d comment %d", brew_id, comment_id)
            usage_ledger.record_usage(
                self.store, feature="comment_reply", model=u_rep.get("_model", self.model),
                ref_type="comment", ref_id=comment_id, usage=dict(u_rep) if u_rep else None,
                latency_ms=int((time.perf_counter() - t_reply) * 1000), status="error", error=str(e),
            )
            requeue_delay = None
            with self._lock:
                prev_retries = self._retry_counts.get(comment_id, 0)
                if prev_retries < len(self.retry_delays):
                    self._retry_counts[comment_id] = prev_retries + 1
                    requeue_delay = self.retry_delays[prev_retries]
                else:
                    self._retry_counts.pop(comment_id, None)
            if requeue_delay is not None:
                logging.info("Scheduling automatic background retry #%d for comment %d in %.1fs",
                             prev_retries + 1, comment_id, requeue_delay)
                retry_ms = time.time_ns() // 1_000_000
                with closing(self.store.connect()) as db:
                    with db:
                        db.execute("UPDATE brew_comments SET ai_reply_ms=? WHERE id=? AND ai_reply_status='pending'",
                                   (retry_ms, comment_id))
                with self._lock:
                    self._inflight.discard(comment_id)
                def _requeue(bid=brew_id, cid=comment_id):
                    try:
                        now_ms = time.time_ns() // 1_000_000
                        with closing(self.store.connect()) as db:
                            r = db.execute("SELECT ai_reply_status FROM brew_comments WHERE id=?", (cid,)).fetchone()
                            if not r or r["ai_reply_status"] != "pending":
                                return
                            with db:
                                db.execute("UPDATE brew_comments SET ai_reply_ms=? WHERE id=?", (now_ms, cid))
                        with self._lock:
                            if cid in self._inflight:
                                return
                            self._inflight.add(cid)
                        cache_media.AI_EXECUTOR.submit(self._run, bid, cid)
                    except Exception:
                        logging.exception("Auto-retry requeue failed for comment %d", cid)
                t = threading.Timer(requeue_delay, _requeue)
                t.daemon = True
                t.start()
            else:
                now = time.time_ns() // 1_000_000
                with closing(self.store.connect()) as db:
                    with db:
                        db.execute("UPDATE brew_comments SET ai_reply_status='error', ai_reply_ms=? WHERE id=?",
                                   (now, comment_id))
                if hasattr(self.store, "bump"):
                    self.store.bump()
        finally:
            with self._lock:
                self._inflight.discard(comment_id)
