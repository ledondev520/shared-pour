"""Two-step coffee bean flavor illustration: GPT flavor & art direction + OpenAI image generation."""
import base64
import json
import logging
import os
import threading
import time
import urllib.error
from contextlib import closing
from pathlib import Path

from server import beans, cache_media, decisions, spaces, usage_ledger
from server.ai_review import DEFAULT_ENDPOINT, DEFAULT_SOL_MODEL, MAX_RUNS_PER_DAY, _today_cn

DEFAULT_IMAGE_MODEL = "gpt-image-2.6-sunburst"
IMAGE_ENDPOINT = "https://api.openai.com/v1/images/generations"
ART_STALE_PENDING_MS = 240_000

ART_BRIEF_SYSTEM = """你是精品手冲咖啡品牌「分杯」的风味研判师与艺术总监。
用户会给你一支咖啡豆的信息（可能附带实拍豆卡原图）。请你做两件事：
1. 研判并确认这支豆子最具代表性的核心风味意象（结合豆卡原图、产区、处理法、烘焙度与风味词）。
2. 为它撰写一段给画图模型用的英文手绘插画提示词（image_prompt）。

硬性要求：
- 禁止使用任何 emoji。
- confirmed_flavors：只输出用「 · 」连接的 3-4 个简洁中文风味词（如「柑橘 · 茉莉花 · 蜂蜜 · 烤榛果」），不超过 40 字；严禁出现任何括号、前缀或「依产区推定 / 豆卡未标注」等解释说明文字。
- art_summary：1 句极简中文插画主题说明（12-26 字，如「暖米纸上的手绘柑橘花枝与蜂蜜水彩」）。
- image_prompt：高质量英文插画提示词（80-160 词），必须遵循：
  1. 风格：warm editorial botanical hand-drawn ink and watercolor / gouache illustration for a specialty coffee bean tasting card, tactile cold-press cotton paper background in soft warm cream (#f5f2ea), delicate fine-liner pen outlines, organic layered watercolor washes, subtle muted forest-green (#385b43) botanical foliage accents.
  2. 内容：把确认的风味具象成自然手绘静物（例如水果切面、花枝、坚果、焦糖/蜂蜜光晕、手冲滤杯或产地山丘轮廓），若提供了豆卡原图，柔和呼应原图的构图氛围与主色调，使其「神似原卡但更像收藏级手绘插画」。
  3. 严禁出现任何文字、字母、数字、品牌 Logo、边框相框或水印（strictly NO text, NO letters, NO numbers, NO typography, NO logos, NO frames, NO watermarks）。
  4. 竖构图 4:5，主体居中留有舒适呼吸感边距。"""

ART_BRIEF_SCHEMA = {
    "type": "object",
    "properties": {
        "confirmed_flavors": {"type": "string"},
        "art_summary": {"type": "string"},
        "image_prompt": {"type": "string"},
    },
    "required": ["confirmed_flavors", "art_summary", "image_prompt"],
    "additionalProperties": False,
}


def _detect_ext(raw: bytes) -> str:
    if raw[:4] == b"RIFF" and raw[8:12] == b"WEBP":
        return "webp"
    if raw[:8] == b"\x89PNG\r\n\x1a\n":
        return "png"
    if raw[:3] == b"\xff\xd8\xff":
        return "jpg"
    raise RuntimeError("生成的图片格式无法识别")


def save_art(db_path: str, bean_id: int, raw: bytes, ext: str) -> None:
    d = beans.image_dir(db_path)
    for old_ext in ("webp", "png", "jpg"):
        old = d / f"bean-{int(bean_id)}-art.{old_ext}"
        if old_ext != ext and old.exists():
            old.unlink(missing_ok=True)
    target = d / f"bean-{int(bean_id)}-art.{ext}"
    tmp = d / f".bean-{int(bean_id)}-art.{ext}.tmp"
    tmp.write_bytes(raw)
    os.replace(tmp, target)
    cache_media.DEFAULT_MEDIA_CACHE.invalidate_file(target)


def resolve_art_path(db, db_path: str, bean_id: int, *, space_id: int | None = None) -> tuple[Path, str]:
    if space_id is None:
        row = db.execute("SELECT art_ext FROM beans WHERE id=?", (bean_id,)).fetchone()
    else:
        row = db.execute("SELECT art_ext FROM beans WHERE id=? AND space_id=?", (bean_id, int(space_id))).fetchone()
    if not row or not row["art_ext"]:
        raise LookupError("art not found")
    ext = row["art_ext"]
    if ext not in ("webp", "png", "jpg"):
        raise LookupError("art not found")
    path = beans.image_dir(db_path) / f"bean-{int(bean_id)}-art.{ext}"
    if not path.is_file():
        raise LookupError("art not found")
    return path, ext


def read_art(db, db_path: str, bean_id: int) -> tuple[bytes, str]:
    path, ext = resolve_art_path(db, db_path, bean_id)
    mime = {"webp": "image/webp", "png": "image/png", "jpg": "image/jpeg"}[ext]
    return path.read_bytes(), mime


def call_openai_flavor_brief(
    api_key: str,
    bean: dict,
    image_bytes: bytes | None = None,
    image_mime: str | None = None,
    model: str = DEFAULT_SOL_MODEL,
    effort: str = "medium",
    endpoint: str = DEFAULT_ENDPOINT,
    timeout: int = 90,
    usage_out: dict | None = None,
) -> dict:
    info = {
        k: bean.get(k, "")
        for k in ("name", "roaster", "origin", "variety", "process", "roast_level", "notes")
        if bean.get(k) and bean.get(k) != "正在识别豆卡..."
    }
    user_parts = [{
        "type": "input_text",
        "text": "请先研判确认这支咖啡豆的风味意象，再输出适合绘制 4:5 手绘水彩风味插画的英文提示词：\n"
                + json.dumps(info, ensure_ascii=False),
    }]
    if image_bytes and image_mime:
        b64 = base64.b64encode(image_bytes).decode("ascii")
        user_parts.append({"type": "input_image", "image_url": f"data:{image_mime};base64,{b64}"})

    payload = {
        "model": model,
        "reasoning": {"effort": effort},
        "max_output_tokens": 2500,
        "input": [
            {"role": "system", "content": ART_BRIEF_SYSTEM},
            {"role": "user", "content": user_parts},
        ],
        "text": {
            "format": {
                "type": "json_schema",
                "name": "coffee_bean_art_brief",
                "strict": True,
                "schema": ART_BRIEF_SCHEMA,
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
        raise RuntimeError(f"OpenAI HTTP {e.code}: {e.read().decode('utf-8', errors='replace')[:220]}") from None
    except Exception as e:
        raise RuntimeError(f"风味研判失败: {e}") from None

    if usage_out is not None:
        usage_out.update(usage_ledger.parse_responses_usage(data))
        usage_out["_model"] = data.get("model", model)
    raw_text = "".join(
        part.get("text", "")
        for item in data.get("output", []) if item.get("type") == "message"
        for part in item.get("content", []) if part.get("type") in ("output_text", "text")
    )
    if not raw_text:
        raise RuntimeError("风味研判返回为空")
    return json.loads(raw_text)


def call_openai_draw_art(
    api_key: str,
    prompt: str,
    model: str = DEFAULT_IMAGE_MODEL,
    size: str = "1024x1280",
    quality: str = "medium",
    output_format: str = "webp",
    endpoint: str = IMAGE_ENDPOINT,
    timeout: int = 150,
    usage_out: dict | None = None,
) -> tuple[bytes, str]:
    payload = {
        "model": model,
        "prompt": prompt,
        "n": 1,
        "size": size,
        "quality": quality,
        "output_format": output_format,
    }
    try:
        data = cache_media.https_post_json(
            endpoint,
            payload,
            headers={"Authorization": "Bearer " + api_key, "Content-Type": "application/json"},
            timeout=timeout,
        )
    except urllib.error.HTTPError as e:
        raise RuntimeError(f"OpenAI 绘图 HTTP {e.code}: {e.read().decode('utf-8', errors='replace')[:220]}") from None
    except Exception as e:
        raise RuntimeError(f"绘图请求失败: {e}") from None

    if usage_out is not None:
        usage_out.update(usage_ledger.parse_image_usage(data))
        usage_out["_model"] = data.get("model", model)
    items = data.get("data") or []
    b64 = items[0].get("b64_json") if items and isinstance(items[0], dict) else ""
    if not b64:
        raise RuntimeError("绘图接口未返回图片数据")
    raw = base64.b64decode(b64)
    return raw, _detect_ext(raw)


class BeanIllustrator:
    """Async two-step illustrator: GPT confirms flavors & prompts -> OpenAI draws hand-painted art."""

    def __init__(self, store, api_key: str | None = None, text_model: str = DEFAULT_SOL_MODEL,
                 image_model: str = DEFAULT_IMAGE_MODEL, brief_caller=None, draw_caller=None,
                 qa_caller=None, max_per_day: int = MAX_RUNS_PER_DAY):
        self.store = store
        self.api_key = (api_key or "").strip()
        self.text_model = text_model
        self.image_model = image_model
        self.brief_caller = brief_caller or call_openai_flavor_brief
        self.draw_caller = draw_caller or call_openai_draw_art
        self.qa_caller = qa_caller or (decisions.qa_generated_image if draw_caller is None else None)
        self.max_per_day = max_per_day
        self._lock = threading.Lock()
        self._inflight: set[int] = set()

    @property
    def enabled(self) -> bool:
        return bool(self.api_key)

    def schedule(self, bean_id: int) -> str:
        if not self.enabled:
            raise RuntimeError("AI 手绘插画尚未配置 API Key")
        with self._lock:
            if bean_id in self._inflight:
                return "pending"
            now = time.time_ns() // 1_000_000
            day = _today_cn()
            with closing(self.store.connect()) as db:
                row = db.execute("SELECT id, art_status, updated_ms, space_id FROM beans WHERE id=?", (bean_id,)).fetchone()
                if not row:
                    raise LookupError("bean not found")
                if row["art_status"] == "pending" and now - int(row["updated_ms"] or 0) <= ART_STALE_PENDING_MS:
                    return "pending"
                if self.max_per_day and self.max_per_day > 0:
                    used_row = db.execute("SELECT count FROM ai_daily_usage WHERE day=?", (day,)).fetchone()
                    if (used_row["count"] if used_row else 0) >= self.max_per_day:
                        raise PermissionError(f"今日 AI 调用次数已达上限（{self.max_per_day} 次），明天再试")
                spaces.consume_space_ai_quota(db, int(row["space_id"] or 0))
                with db:
                    db.execute("UPDATE beans SET art_status='pending', art_error='', updated_ms=? WHERE id=?",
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
        stage = "brief"
        try:
            with closing(self.store.connect()) as db:
                try:
                    bean = beans.get_bean(db, bean_id)
                except LookupError:
                    return
                img_bytes, img_mime = None, None
                if bean["has_image"]:
                    img_bytes, img_mime = beans.read_image(db, self.store.path, bean_id)
            deferred_usage: list[dict] = []
            u_brief: dict = {}
            if self.brief_caller is call_openai_flavor_brief:
                brief = self.brief_caller(
                    self.api_key, bean, image_bytes=img_bytes, image_mime=img_mime,
                    model=self.text_model, usage_out=u_brief,
                )
            else:
                brief = self.brief_caller(
                    self.api_key, bean, image_bytes=img_bytes, image_mime=img_mime, model=self.text_model,
                )
            deferred_usage.append({
                "feature": "bean_art_brief", "model": u_brief.get("_model", self.text_model),
                "usage": u_brief, "latency_ms": int((time.perf_counter() - t0) * 1000),
            })
            prompt = str(brief.get("image_prompt", "")).strip()
            if not prompt:
                raise RuntimeError("未能生成有效的插画提示词")
            stage = "draw"
            t1 = time.perf_counter()
            u_draw: dict = {}
            if self.draw_caller is call_openai_draw_art:
                raw_art, ext = self.draw_caller(self.api_key, prompt, model=self.image_model, usage_out=u_draw)
            else:
                raw_art, ext = self.draw_caller(self.api_key, prompt, model=self.image_model)
            deferred_usage.append({
                "feature": "bean_art_draw", "model": u_draw.get("_model", self.image_model),
                "usage": u_draw, "latency_ms": int((time.perf_counter() - t1) * 1000),
            })
            # Scenario 4: Ultra-cheap gpt-6-luna QA check; retry once if garbled text or broken art detected.
            if self.qa_caller:
                try:
                    mime_map = {"webp": "image/webp", "png": "image/png", "jpg": "image/jpeg"}
                    qa = self.qa_caller(
                        self.api_key, raw_art, mime_map.get(ext, "image/webp"), "bean_art",
                        store=self.store, ref_type="bean", ref_id=bean_id,
                    )
                    if not qa.get("passed", True):
                        retry_prompt = prompt + " CRITICAL: strictly zero text, zero letters, zero words, clean centered botanical watercolor."
                        t2 = time.perf_counter()
                        u_draw2: dict = {}
                        if self.draw_caller is call_openai_draw_art:
                            raw_art, ext = self.draw_caller(self.api_key, retry_prompt, model=self.image_model, usage_out=u_draw2)
                        else:
                            raw_art, ext = self.draw_caller(self.api_key, retry_prompt, model=self.image_model)
                        deferred_usage.append({
                            "feature": "bean_art_draw", "model": u_draw2.get("_model", self.image_model),
                            "usage": u_draw2, "latency_ms": int((time.perf_counter() - t2) * 1000),
                        })
                except Exception as qae:
                    logging.warning("Bean art QA skipped for bean %d: %s", bean_id, qae)
            with closing(self.store.connect()) as db:
                if not db.execute("SELECT 1 FROM beans WHERE id=?", (bean_id,)).fetchone():
                    return
            raw_art, ext = beans.optimize_image_bytes(raw_art, ext, target_ext="webp", max_side=1024, quality=82)
            now = time.time_ns() // 1_000_000
            confirmed = beans._clean_flavors(brief.get("confirmed_flavors", ""))
            summary = str(brief.get("art_summary", "")).strip()[:120]
            with closing(self.store.connect()) as db:
                db.execute("BEGIN IMMEDIATE")
                try:
                    cur = db.execute("SELECT notes FROM beans WHERE id=?", (bean_id,)).fetchone()
                    if not cur:
                        db.rollback()
                        return
                    save_art(self.store.path, bean_id, raw_art, ext)
                    final_notes = cur["notes"] or confirmed
                    db.execute(
                        """UPDATE beans
                           SET art_ext=?, art_status='ready', art_error='', art_summary=?,
                               show_art=1, notes=?, updated_ms=?
                           WHERE id=?""",
                        (ext, summary, final_notes, now, bean_id),
                    )
                    db.commit()
                except Exception:
                    db.rollback()
                    raise
            if hasattr(self.store, "bump"):
                self.store.bump()
            for item in deferred_usage:
                usage_ledger.record_usage(
                    self.store, feature=item["feature"], model=item["model"],
                    effort="medium", ref_type="bean", ref_id=bean_id,
                    usage=item["usage"], latency_ms=item["latency_ms"], status="ok",
                )
            logging.info("Bean illustration ready for bean %d (%s, %d bytes)", bean_id, ext, len(raw_art))
        except Exception as e:
            logging.exception("Bean illustration failed for bean %d", bean_id)
            now = time.time_ns() // 1_000_000
            with closing(self.store.connect()) as db:
                with db:
                    cur_err = db.execute(
                        "UPDATE beans SET art_status='error', art_error=?, updated_ms=? WHERE id=?",
                        (str(e)[:240], now, bean_id),
                    )
            if cur_err.rowcount and hasattr(self.store, "bump"):
                self.store.bump()
            usage_ledger.record_usage(
                self.store,
                feature="bean_art_draw" if stage == "draw" else "bean_art_brief",
                model=self.image_model if stage == "draw" else self.text_model,
                effort="medium", ref_type="bean", ref_id=bean_id,
                latency_ms=int((time.perf_counter() - t0) * 1000), status="error", error=str(e),
            )
        finally:
            with self._lock:
                self._inflight.discard(bean_id)
