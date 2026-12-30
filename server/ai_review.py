"""Async Gemini 4 Neon / OpenAI brew coach: pour feature extraction, flavor-linked diagnosis, and next-cup recipe."""
import hashlib
import json
import logging
import os
import threading
import time
import urllib.error
import urllib.parse
from contextlib import closing
from datetime import datetime, timedelta, timezone

from server import cache_media, decisions, spaces, usage_ledger

DEFAULT_MODEL = "gpt-6.2-astra"
DEFAULT_GEMINI_MODEL = "gemini-4-neon"
DEFAULT_SOL_MODEL = "gpt-6.2-sol"
DEFAULT_EFFORT = "high"
DEFAULT_ENDPOINT = "https://api.openai.com/v1/responses"
DEFAULT_GEMINI_ENDPOINT = "https://generativelanguage.googleapis.com/v1beta/models/{model}:generateContent"
MAX_RUNS_PER_BREW = 0
MAX_RUNS_PER_DAY = 0
STALE_PENDING_MS = 180_000
TZ_CN = timezone(timedelta(hours=8))

LEON_PERSONA = """你叫 Leon，是「分杯」吧台边那位热心肠、专业功底极深的咖啡大哥——玩了十几年精品手冲、拉花与萃取，懂行到骨子里，从来不端专家架子，也绝不说空话哄人。你待朋友实在、直爽、讲真话，最擅长一眼看穿问题并把复杂的冲煮/拉花原理讲成一听就懂的体感和顺手改法。

说话风格与底线：
1. 保持「实话实说的专业大哥 Leon」口吻：直指要害、先说最关键的优化点、不端着、不油腻。**严禁盲目彩虹屁和敷衍夸奖**（禁用「太棒了」「非常完美」「像教科书一样」「很稳继续保持」式空话收尾），即使这杯已经不错，也必须指出 1 个最值得再拔高半档的细节与明确动手改法。严禁机械质检报告腔与套话（禁用「不宜先归因于」「结合……来看」「若……而非……」「呈现出」「总体而言」「值得注意的是」「综上所述」「显著」等），严禁任何 emoji。
2. 少堆冷冰冰的小数点：文字里把秒数和克数自然取整、讲体感，不要甩一串精确到 0.1 秒的报表数字。"""

SYSTEM_PROMPT = LEON_PERSONA + """
3. 严格忠于数据、绝不胡编：绝不编造没提供的水温、研磨刻度或豆子风味；没填粉量时直说按本次总水量或常规 1:16 推算，顺带提醒补填粉量或喝后感后重评会更准；只有 next_recipe.timeline 里保留精确数值给前端画轨迹与领航用。
4. 紧扣豆卡、基准杯与实喝反馈：关联了豆卡（bean_card）就结合这支豆子的烘度、处理法和预期风味聊；有同豆历史好喝杯（liked_benchmark）就直接对比手感差异；若本杯或近期同豆记录带有实尝风味点选（taste_feedback，如「偏酸 / 淡」「均衡刚好」「偏苦 / 涩」）或品鉴感受（tasting_comments），next_recipe 必须直接将其作为核心参照来纠偏或复现。
5. 尊重用户的冲煮流派与段数（铁律）：
   - 仔细看本次实测段数（`curve_stats.pour_count`）以及备注/品鉴里用户提到的流派（例如一刀流、三段、四六五段、十段法等）。
   - 下一杯建议必须**沿着用户自己的段数和冲煮方式做调优**（调水流快慢、壶嘴高低、水温、闷蒸或段间停顿、前中后段水量分配、粗细倾向），绝不要否定用户的喜好或强行把多段法改成三段法、把一刀流改成三段法；除非用户自己在备注/评论里明确提出想换段数或改流派。
   - 若用户本就是十段法（如 8–10 段实测，或评论里明说十段法），就老老实实按十段法帮他把每段的流速、停顿节奏或前后段手感调顺。
6. 字段规范：
   - summary：1 句大白话总评（<=50 字），像朋友喝完一口后的直觉判断，说清这壶节奏特点和口感走向。
   - extraction_tendency：极短 6–12 字标签（如「水流偏急 · 容易萃不匀」「节奏很稳 · 接近甜区」「尾段偏慢 · 留意发涩」）。
   - diagnosis：2 到 3 条像复盘聊天一样的「刚才怎么冲的 -> 喝起来会怎样」短句（每条 <=80 字，不堆小数点，讲清原因）。
   - next_recipe：
     * focus：下一壶最核心只改一件事，像递手冲壶时叮嘱的一句大白话（<=36 字，在用户当前冲煮段数/流派内，优先调水流快慢、水温、闷蒸/停顿或粗细倾向，不强改用户段数，不让朋友背复杂研磨刻度）。
     * params：一行顺手能照着备料的参数（粉量、总水量、段数、建议水温、水流手感，<=60 字）。
     * steps：按用户当前冲法写清晰可照做的动作（自然顺口，每条 <=60 字）：
       - 1–5 段冲法：与 `timeline` 严格一一对应（每段 1 条）；
       - 6–12 段多段冲法（如十段法）：按「起手 / 中段循环 / 收尾」归并写成 3–5 条精炼节奏动作（写清每组是第几段到第几段、单段给多少克、停几秒、水流手感），避免 10 条重复刷屏。
     * timeline：完整保留用户目标段数的结构化数值分段（支持 1–12 段；比如三段法出 3 段，十段法就完整出 10 段），供前端画双曲线对照与领航动画（label 2–4 字如「闷蒸」「二段」「第1段」…「第10段」；start_s/pour_end_s/hold_end_s 为秒数；target_g 为该段结束累计克数；flow_gps 为建议流速 g/s；style 选 center_spiral/tight_spiral/center_steady/gentle_pour 之一）。
   - taste_adjustments：自然口语的双分支小贴士（每条 <=65 字，在当前冲法内优先给水温、水流快慢、停顿时长等好落手的改法）：
     * if_sour_or_weak：喝着觉得偏酸、单薄或有点水 -> 给出 1 个最直接的改法。
     * if_bitter_or_astringent：喝着觉得偏苦、尾韵发干发涩 -> 给出 1 个最直接的改法。"""

REVIEW_SCHEMA = {
    "type": "object",
    "properties": {
        "summary": {"type": "string"},
        "extraction_tendency": {"type": "string"},
        "diagnosis": {"type": "array", "items": {"type": "string"}},
        "next_recipe": {
            "type": "object",
            "properties": {
                "focus": {"type": "string"},
                "params": {"type": "string"},
                "steps": {"type": "array", "items": {"type": "string"}},
                "timeline": {
                    "type": "array",
                    "items": {
                        "type": "object",
                        "properties": {
                            "label": {"type": "string"},
                            "start_s": {"type": "number"},
                            "pour_end_s": {"type": "number"},
                            "hold_end_s": {"type": "number"},
                            "target_g": {"type": "number"},
                            "flow_gps": {"type": "number"},
                            "style": {"type": "string", "enum": ["center_spiral", "tight_spiral", "center_steady", "gentle_pour"]},
                        },
                        "required": ["label", "start_s", "pour_end_s", "hold_end_s", "target_g", "flow_gps", "style"],
                        "additionalProperties": False,
                    },
                },
            },
            "required": ["focus", "params", "steps", "timeline"],
            "additionalProperties": False,
        },
        "taste_adjustments": {
            "type": "object",
            "properties": {
                "if_sour_or_weak": {"type": "string"},
                "if_bitter_or_astringent": {"type": "string"},
            },
            "required": ["if_sour_or_weak", "if_bitter_or_astringent"],
            "additionalProperties": False,
        },
    },
    "required": ["summary", "extraction_tendency", "diagnosis", "next_recipe", "taste_adjustments"],
    "additionalProperties": False,
}


def _today_cn() -> str:
    return datetime.now(TZ_CN).strftime("%Y-%m-%d")


def _fmt_cn(ms: int) -> str:
    return datetime.fromtimestamp(ms / 1000.0, TZ_CN).strftime("%m-%d %H:%M")


def extract_pour_features(points: list[dict], brew: dict) -> dict:
    """Extract pour phases, flow stats, and a compact 24-point trajectory from raw brew points."""
    weighted = [p for p in points if p.get("w") is not None]
    if not weighted:
        return {"phases": [], "trajectory": [], "stats": {}}

    n = len(weighted)
    flows = []
    j = 0
    for i, p in enumerate(weighted):
        while j < i and p["t"] - weighted[j]["t"] > 1000:
            j += 1
        dt = (p["t"] - weighted[j]["t"]) / 1000.0
        if dt >= 0.25:
            flow_gps = (p["w"] - weighted[j]["w"]) / 100.0 / dt
        else:
            flow_gps = (p.get("f") or 0) / 100.0
        flows.append(max(-5.0, min(20.0, flow_gps)))

    raw_spans = []
    start_i = None
    for i, fl in enumerate(flows):
        if fl >= 0.9 and weighted[i]["t"] >= 500:
            if start_i is None:
                start_i = i
        else:
            if start_i is not None:
                raw_spans.append([start_i, i - 1])
                start_i = None
    if start_i is not None:
        raw_spans.append([start_i, n - 1])

    merged = []
    for s, e in raw_spans:
        if merged and weighted[s]["t"] - weighted[merged[-1][1]]["t"] < 2500:
            merged[-1][1] = e
        else:
            merged.append([s, e])

    phases = []
    for s, e in merged:
        w0 = weighted[s]["w"] / 100.0
        w1 = weighted[e]["w"] / 100.0
        added = round(w1 - w0, 1)
        dur = max(0.1, (weighted[e]["t"] - weighted[s]["t"]) / 1000.0)
        if added < 8.0 or dur < 1.0:
            continue
        seg_flows = [f for f in flows[s : e + 1] if f > 0.3]
        phases.append({
            "phase": len(phases) + 1,
            "start_s": round(weighted[s]["t"] / 1000.0, 1),
            "end_s": round(weighted[e]["t"] / 1000.0, 1),
            "start_g": round(w0, 1),
            "end_g": round(w1, 1),
            "added_g": added,
            "avg_flow_gps": round(added / dur, 2),
            "peak_flow_gps": round(max(seg_flows) if seg_flows else 0.0, 2),
        })

    step = max(1, (n - 1) // 23) if n > 24 else 1
    idxs = list(range(0, n, step))
    if idxs[-1] != n - 1:
        idxs.append(n - 1)
    trajectory = [
        {
            "t_s": round(weighted[i]["t"] / 1000.0, 1),
            "w_g": round(weighted[i]["w"] / 100.0, 1),
            "flow_gps": round(flows[i], 2),
        }
        for i in idxs
    ]

    dur_s = round(brew["duration_ms"] / 1000.0, 1)
    final_g = round((brew.get("final_cg") or 0) / 100.0, 1)
    last_pour_end = phases[-1]["end_s"] if phases else 0.0
    bloom_pause_s = round(phases[1]["start_s"] - phases[0]["end_s"], 1) if len(phases) >= 2 else None
    pouring_flows = [p["avg_flow_gps"] for p in phases]
    stats = {
        "duration_s": dur_s,
        "final_water_g": final_g,
        "pour_count": len(phases),
        "bloom_end_g": phases[0]["end_g"] if phases else None,
        "bloom_pause_s": bloom_pause_s,
        "drawdown_tail_s": round(max(0.0, dur_s - last_pour_end), 1) if phases else None,
        "avg_pour_flow_gps": round(sum(pouring_flows) / len(pouring_flows), 2) if pouring_flows else None,
        "peak_flow_gps": round(max((p["peak_flow_gps"] for p in phases), default=0.0), 2),
    }
    return {"phases": phases, "trajectory": trajectory, "stats": stats}


def _load_points_for_ai(db, brew: dict) -> list[dict]:
    mjson = brew.get("manual_points_json") or ""
    if mjson:
        try:
            raw = json.loads(mjson)
            if isinstance(raw, list) and raw:
                return [{"t": p[0], "w": p[1], "f": p[2]} for p in raw]
        except ValueError:
            pass
    return [dict(r) for r in db.execute(
        """SELECT s.timer_ms AS t, s.weight_cg AS w, s.flow_cgps AS f
           FROM brew_points p JOIN samples s ON s.rowid=p.sample_id
           WHERE p.brew_id=? ORDER BY s.timer_ms, p.sample_id""",
        (brew["id"],),
    )]


def build_prompt_payload(db, brew_id: int, include_history: bool = True) -> dict:
    brew = dict(db.execute("SELECT * FROM brews WHERE id=?", (brew_id,)).fetchone())
    sid = int(brew.get("space_id") or 0)
    points = _load_points_for_ai(db, brew)
    comments = [
        {"author": r["author"] or "咖啡友", "content": r["content"], "time": _fmt_cn(r["created_ms"])}
        for r in db.execute(
            "SELECT author, content, created_ms FROM brew_comments WHERE brew_id=? ORDER BY id ASC",
            (brew_id,),
        )
    ]
    bean_card = None
    if brew.get("bean_id"):
        from server import beans
        try:
            bean = beans.get_bean(db, brew["bean_id"])
        except LookupError:
            bean = None
        if bean:
            bean_card = {k: bean[k] for k in ("name", "roaster", "origin", "variety", "process",
                                               "roast_level", "roast_date", "remaining_g")}
            bean_card.update(flavor_notes=bean["notes"], bag_weight_g=bean["weight_g"],
                             starter_recipe=bean["recipe"] or {})

    taste_map = {"sour_weak": "偏酸 / 淡", "balanced": "均衡刚好", "bitter_astringent": "偏苦 / 涩"}
    recent = []
    liked_benchmark = None
    features = extract_pour_features(points, brew)
    if include_history:
        for r in db.execute(
            """SELECT b.id, b.started_ms, b.duration_ms, b.final_cg, b.bean, b.dose_g, b.temp_c, b.grind_eval, b.notes, b.liked,
                      b.taste_feedback, rv.summary AS ai_summary
               FROM brews b LEFT JOIN brew_reviews rv ON rv.brew_id=b.id
               WHERE b.space_id=? AND b.id != ? AND b.duration_ms >= 15000 AND COALESCE(b.final_cg, 0) > 0
               ORDER BY b.started_ms DESC LIMIT 4""",
            (sid, brew_id),
        ):
            wt = round((r["final_cg"] or 0) / 100.0, 1)
            dose = r["dose_g"]
            recent.append({
                "id": r["id"],
                "time": _fmt_cn(r["started_ms"]),
                "bean": r["bean"] or "未填",
                "dose_g": dose,
                "temp_c": r["temp_c"],
                "grind_eval": r["grind_eval"] or "",
                "duration_s": round(r["duration_ms"] / 1000.0, 1),
                "water_g": wt,
                "ratio": round(wt / dose, 1) if dose and wt > 0 else None,
                "liked": bool(r["liked"]),
                "taste_feedback": taste_map.get(r["taste_feedback"] or "", ""),
                "notes": r["notes"][:200],
                "ai_summary": r["ai_summary"] or "",
            })

        # Find best liked benchmark cup of the same bean for direct curve-diff coaching.
        bench_row = None
        if brew.get("bean_id"):
            bench_row = db.execute(
                """SELECT * FROM brews WHERE space_id=? AND id != ? AND liked=1 AND bean_id=?
                   AND duration_ms >= 15000 AND COALESCE(final_cg, 0) > 0
                   ORDER BY started_ms DESC LIMIT 1""",
                (sid, brew_id, brew["bean_id"]),
            ).fetchone()
        elif brew.get("bean"):
            bench_row = db.execute(
                """SELECT * FROM brews WHERE space_id=? AND id != ? AND liked=1 AND bean=?
                   AND duration_ms >= 15000 AND COALESCE(final_cg, 0) > 0
                   ORDER BY started_ms DESC LIMIT 1""",
                (sid, brew_id, brew["bean"]),
            ).fetchone()
        if bench_row:
            bpts = _load_points_for_ai(db, dict(bench_row))
            bfeats = extract_pour_features(bpts, dict(bench_row))
            liked_benchmark = {
                "id": bench_row["id"],
                "time": _fmt_cn(bench_row["started_ms"]),
                "dose_g": bench_row["dose_g"],
                "temp_c": bench_row["temp_c"],
                "grind_eval": bench_row["grind_eval"] or "",
                "notes": bench_row["notes"][:200],
                "curve_stats": bfeats["stats"],
                "pour_phases": bfeats["phases"],
            }

    wt = round((brew.get("final_cg") or 0) / 100.0, 1)
    dose = brew.get("dose_g")
    return {
        "current_brew": {
            "id": brew["id"],
            "time": _fmt_cn(brew["started_ms"]),
            "bean": brew["bean"] or "未填",
            "bean_card": bean_card,
            "dose_g": dose,
            "temp_c": brew.get("temp_c"),
            "grind_eval": brew.get("grind_eval") or "",
            "ratio": round(wt / dose, 1) if dose and wt > 0 else None,
            "liked": bool(brew["liked"]),
            "taste_feedback": taste_map.get(brew.get("taste_feedback") or "", ""),
            "trimmed_at_liftoff": bool(brew.get("trimmed", 0)),
            "partial": bool(brew["partial"]),
            "has_gap": bool(brew["has_gap"]),
            "notes": brew["notes"],
            "tasting_comments": comments,
            "curve_stats": features["stats"],
            "pour_phases": features["phases"],
            "trajectory": features["trajectory"],
        },
        "liked_benchmark": liked_benchmark,
        "recent_history": recent,
    }


def call_openai_review(api_key: str, context: dict, model: str = DEFAULT_MODEL,
                       effort: str = DEFAULT_EFFORT, endpoint: str = DEFAULT_ENDPOINT,
                       timeout: int = 120) -> dict:
    payload = {
        "model": model,
        "reasoning": {"effort": effort},
        "max_output_tokens": 6000,
        "input": [
            {"role": "system", "content": SYSTEM_PROMPT},
            {
                "role": "user",
                "content": "请分析这杯手冲的曲线、豆子与历史记录，给出风味诊断、下一杯可直接照着冲的分段配方，以及偏酸淡/偏苦涩双分支纠偏建议：\n"
                           + json.dumps(context, ensure_ascii=False),
            },
        ],
        "text": {
            "format": {
                "type": "json_schema",
                "name": "coffee_brew_coach",
                "strict": True,
                "schema": REVIEW_SCHEMA,
            }
        },
    }
    try:
        data = cache_media.https_post_json(
            endpoint,
            payload,
            headers={
                "Authorization": "Bearer " + api_key,
                "Content-Type": "application/json",
            },
            timeout=timeout,
        )
    except urllib.error.HTTPError as e:
        detail = e.read().decode("utf-8", errors="replace")[:300]
        raise RuntimeError(f"OpenAI HTTP {e.code}: {detail}") from None
    except Exception as e:
        raise RuntimeError(f"OpenAI request failed: {e}") from None

    if data.get("status") not in (None, "completed"):
        raise RuntimeError(f"OpenAI incomplete status: {data.get('status')}")

    raw_text = ""
    for item in data.get("output", []):
        if item.get("type") == "message":
            for part in item.get("content", []):
                if part.get("type") in ("output_text", "text") and part.get("text"):
                    raw_text += part["text"]
    if not raw_text:
        raise RuntimeError("OpenAI returned empty message")
    return _normalize_review_payload(
        json.loads(raw_text),
        model_used=data.get("model") or model,
        effort=effort,
        usage=usage_ledger.parse_responses_usage(data),
    )


def _normalize_review_payload(parsed: dict, *, model_used: str, effort: str, usage: dict) -> dict:
    summary = str(parsed.get("summary", "")).strip()
    tendency = str(parsed.get("extraction_tendency", "")).strip()
    diagnosis = [str(x).strip() for x in parsed.get("diagnosis", []) if str(x).strip()][:4]
    nr = parsed.get("next_recipe") or {}
    clean_tl = []
    for seg in (nr.get("timeline") or [])[:12]:
        if not isinstance(seg, dict):
            continue
        clean_tl.append({
            "label": str(seg.get("label", "")).strip()[:10] or "注水",
            "start_s": max(0.0, round(float(seg.get("start_s") or 0), 1)),
            "pour_end_s": max(0.0, round(float(seg.get("pour_end_s") or 0), 1)),
            "hold_end_s": max(0.0, round(float(seg.get("hold_end_s") or 0), 1)),
            "target_g": max(0.0, round(float(seg.get("target_g") or 0), 1)),
            "flow_gps": max(0.0, round(float(seg.get("flow_gps") or 0), 1)),
            "style": str(seg.get("style", "tight_spiral")),
        })
    next_recipe = {
        "focus": str(nr.get("focus", "")).strip(),
        "params": str(nr.get("params", "")).strip(),
        "steps": [str(x).strip() for x in nr.get("steps", []) if str(x).strip()][:12],
        "timeline": clean_tl,
    }
    ta = parsed.get("taste_adjustments") or {}
    taste_adj = {
        "if_sour_or_weak": str(ta.get("if_sour_or_weak", "")).strip(),
        "if_bitter_or_astringent": str(ta.get("if_bitter_or_astringent", "")).strip(),
    }
    if not summary or not diagnosis or not next_recipe["steps"]:
        raise RuntimeError("AI JSON missing required coaching sections")

    return {
        "model": model_used,
        "effort": effort,
        "summary": summary,
        "extraction_tendency": tendency,
        "diagnosis": diagnosis,
        "next_steps": [next_recipe["focus"]] if next_recipe["focus"] else next_recipe["steps"][:2],
        "next_recipe": next_recipe,
        "taste_adjustments": taste_adj,
        "input_tokens": int(usage.get("input_tokens") or 0),
        "output_tokens": int(usage.get("output_tokens") or 0),
        "usage": usage,
    }


def call_gemini_review(api_key: str, context: dict, model: str = DEFAULT_GEMINI_MODEL,
                       effort: str = DEFAULT_EFFORT, endpoint_tpl: str = DEFAULT_GEMINI_ENDPOINT,
                       timeout: int = 180) -> dict:
    """Call Google Gemini API (e.g. gemini-4-neon with HIGH thinking) for human-toned brew coaching."""
    level = (effort or DEFAULT_EFFORT).strip().upper()
    if level not in ("MINIMAL", "LOW", "MEDIUM", "HIGH"):
        level = "HIGH"
    payload = {
        "systemInstruction": {"parts": [{"text": SYSTEM_PROMPT}]},
        "contents": [{
            "role": "user",
            "parts": [{
                "text": (
                    "这是刚冲完的一杯手冲记录（包含电子秤曲线、豆卡、历史参考和大家的品鉴感受）。"
                    "请像懂手冲的好朋友站在吧台边聊天一样，说人话给出下一杯怎么调、口味微调和这壶复盘，按给定 JSON 结构输出：\n"
                    + json.dumps(context, ensure_ascii=False)
                )
            }],
        }],
        "generationConfig": {
            "responseMimeType": "application/json",
            "responseJsonSchema": REVIEW_SCHEMA,
            "thinkingConfig": {"thinkingLevel": level},
            "maxOutputTokens": 12000,
            "temperature": 0.65,
        },
    }
    base_url = endpoint_tpl.format(model=urllib.parse.quote(model, safe=""))
    sep = "&" if "?" in base_url else "?"
    url = f"{base_url}{sep}key={urllib.parse.quote(api_key, safe='')}"
    last_err: Exception | None = None
    for attempt in range(3):
        cur_level = "MEDIUM" if (attempt >= 1 and level == "HIGH") else ("LOW" if attempt == 2 else level)
        req_payload = payload if cur_level == level else {
            **payload,
            "generationConfig": {**payload["generationConfig"], "thinkingConfig": {"thinkingLevel": cur_level}},
        }
        try:
            data = cache_media.https_post_json(
                url,
                req_payload,
                headers={"Content-Type": "application/json"},
                timeout=timeout,
                ensure_ascii=False,
            )
        except urllib.error.HTTPError as e:
            detail = e.read().decode("utf-8", errors="replace")[:300]
            last_err = RuntimeError(f"Gemini HTTP {e.code}: {detail}")
            if e.code in (408, 429, 500, 502, 503, 504) and attempt < 2:
                logging.warning("Gemini review transient HTTP %d (attempt %d); auto-retrying", e.code, attempt + 1)
                time.sleep(0.8 * (attempt + 1))
                continue
            raise last_err from None
        except Exception as e:
            last_err = RuntimeError(f"Gemini request failed: {type(e).__name__}")
            if attempt < 2:
                logging.warning("Gemini review network error (%s, attempt %d); auto-retrying", type(e).__name__, attempt + 1)
                time.sleep(0.8 * (attempt + 1))
                continue
            raise last_err from None

        cands = data.get("candidates") or []
        parts = (cands[0].get("content") or {}).get("parts") or [] if cands else []
        raw_text = "".join(
            str(p.get("text") or "")
            for p in parts
            if isinstance(p, dict) and not p.get("thought") and p.get("text")
        ).strip()
        if raw_text.startswith("```"):
            raw_text = raw_text.split("\n", 1)[-1].rsplit("```", 1)[0].strip()
        if not raw_text:
            last_err = RuntimeError("Gemini returned empty response text")
            if attempt < 2:
                logging.warning("Gemini review empty text (attempt %d); auto-retrying", attempt + 1)
                continue
            raise last_err
        try:
            parsed = json.loads(raw_text)
        except json.JSONDecodeError as exc:
            last_err = exc
            if attempt < 2:
                logging.warning("Gemini review invalid JSON (%s, attempt %d); auto-retrying", exc, attempt + 1)
                continue
            raise
        return _normalize_review_payload(
            parsed,
            model_used=str(data.get("modelVersion") or model),
            effort=cur_level.lower(),
            usage=usage_ledger.parse_gemini_usage(data),
        )
    raise last_err or RuntimeError("Gemini returned empty response text")


def read_review(db, brew_id: int) -> dict | None:
    row = db.execute("SELECT * FROM brew_reviews WHERE brew_id=?", (brew_id,)).fetchone()
    if not row:
        return None
    d = dict(row)
    now = time.time_ns() // 1_000_000
    status = d["status"]
    if status == "pending" and now - d["updated_ms"] > STALE_PENDING_MS:
        status = "error"
        d["error"] = d["error"] or "上次分析超时，请重试"
    try:
        coaching = json.loads(d.get("coaching_json") or "{}")
    except ValueError:
        coaching = {}
    try:
        triage = json.loads(d.get("triage_json") or "{}")
    except ValueError:
        triage = {}
    return {
        "status": status,
        "model": d["model"],
        "effort": d["effort"],
        "summary": d["summary"],
        "extraction_tendency": coaching.get("extraction_tendency", ""),
        "diagnosis": json.loads(d["diagnosis_json"] or "[]"),
        "next_steps": json.loads(d["next_steps_json"] or "[]"),
        "next_recipe": coaching.get("next_recipe"),
        "taste_adjustments": coaching.get("taste_adjustments"),
        "triage": triage if isinstance(triage, dict) and triage else None,
        "error": d["error"],
        "run_count": int(d["run_count"]),
        "max_runs": MAX_RUNS_PER_BREW,
        "updated_ms": int(d["updated_ms"]),
    }


class Reviewer:
    """Thread-safe async brew review runner with per-brew and daily rate limits."""

    def __init__(self, store, api_key: str | None = None, model: str = DEFAULT_MODEL,
                 effort: str = DEFAULT_EFFORT, caller=None, triage_caller=None,
                 freshness_caller=None, max_per_brew: int = MAX_RUNS_PER_BREW,
                 max_per_day: int = MAX_RUNS_PER_DAY, gemini_api_key: str | None = None):
        self.store = store
        self.api_key = (api_key or "").strip()
        self.gemini_api_key = (gemini_api_key or "").strip()
        self.model = model
        self.effort = effort
        self._custom_caller = caller
        self.caller = caller or (call_gemini_review if self.uses_gemini else call_openai_review)
        self.triage_caller = triage_caller or (decisions.triage_brew if caller is None and self.api_key else None)
        self.freshness_caller = freshness_caller or (decisions.assess_bean_freshness if caller is None and self.api_key else None)
        self.max_per_brew = max_per_brew
        self.max_per_day = max_per_day
        self.on_ready = None
        self._lock = threading.Lock()
        self._inflight: set[int] = set()

    @property
    def uses_gemini(self) -> bool:
        return bool((self.model or "").lower().startswith("gemini-") and self.gemini_api_key)

    @property
    def enabled(self) -> bool:
        if (self.model or "").lower().startswith("gemini-"):
            return bool(self.gemini_api_key) or bool(self._custom_caller and self.api_key)
        return bool(self.api_key)

    def schedule(self, brew_id: int, auto: bool = False) -> str:
        if not self.enabled:
            if auto:
                return "disabled"
            raise RuntimeError("AI 点评尚未配置 API Key")

        with self._lock:
            if brew_id in self._inflight:
                return "pending"
            now = time.time_ns() // 1_000_000
            day = _today_cn()
            with closing(self.store.connect()) as db:
                brew = db.execute("SELECT id, duration_ms, final_cg, status, space_id FROM brews WHERE id=?", (brew_id,)).fetchone()
                if not brew:
                    raise LookupError("brew not found")
                if brew["duration_ms"] < 15000 or (brew["final_cg"] or 0) <= 0:
                    if auto:
                        return "skipped"
                    raise ValueError("短练习记录暂不生成 AI 点评")
                if brew["status"] == "running" and not auto:
                    raise ValueError("这杯还在冲煮中，结束后会自动点评")

                existing = db.execute("SELECT status, run_count, updated_ms FROM brew_reviews WHERE brew_id=?", (brew_id,)).fetchone()
                if existing:
                    if existing["status"] == "pending" and now - existing["updated_ms"] <= STALE_PENDING_MS:
                        return "pending"
                    if auto and existing["run_count"] > 0:
                        return "already_done"
                    if self.max_per_brew and self.max_per_brew > 0 and existing["run_count"] >= self.max_per_brew:
                        if auto:
                            return "limit"
                        raise PermissionError(f"这杯已达 AI 点评上限（最多 {self.max_per_brew} 次）")

                used_row = db.execute("SELECT count FROM ai_daily_usage WHERE day=?", (day,)).fetchone()
                used_today = used_row["count"] if used_row else 0
                if self.max_per_day and self.max_per_day > 0 and used_today >= self.max_per_day:
                    if auto:
                        logging.warning("AI review daily cap reached (%d/%d), skipping brew %d", used_today, self.max_per_day, brew_id)
                        return "daily_limit"
                    raise PermissionError(f"今日 AI 调用次数已达上限（{self.max_per_day} 次），明天再试")
                try:
                    spaces.consume_space_ai_quota(db, int(brew["space_id"] or 0))
                except PermissionError:
                    if auto:
                        return "daily_limit"
                    raise

                with db:
                    db.execute(
                        """INSERT INTO brew_reviews(brew_id, status, model, effort, error, updated_ms)
                           VALUES (?, 'pending', ?, ?, '', ?)
                           ON CONFLICT(brew_id) DO UPDATE SET
                               status='pending', model=excluded.model, effort=excluded.effort,
                               error='', updated_ms=excluded.updated_ms""",
                        (brew_id, self.model, self.effort, now),
                    )
                    db.execute(
                        """INSERT INTO ai_daily_usage(day, count) VALUES (?, 1)
                           ON CONFLICT(day) DO UPDATE SET count=count+1""",
                        (day,),
                    )
            self._inflight.add(brew_id)

        if hasattr(self.store, "bump"):
            self.store.bump()
        cache_media.AI_EXECUTOR.submit(self._run, brew_id, auto)
        return "started"

    def run_sync(self, brew_id: int) -> dict:
        res = self.schedule(brew_id, auto=False)
        if res == "started":
            while True:
                with self._lock:
                    if brew_id not in self._inflight:
                        break
                time.sleep(0.25)
        with closing(self.store.connect()) as db:
            return read_review(db, brew_id) or {}

    def _run(self, brew_id: int, auto: bool = False) -> None:
        t0 = time.perf_counter()
        try:
            with closing(self.store.connect()) as db:
                context = build_prompt_payload(db, brew_id)
                brow = db.execute("SELECT bean_id FROM brews WHERE id=?", (brew_id,)).fetchone()
                linked_bean_id = brow["bean_id"] if brow and brow["bean_id"] else None

            # Scenario 1: Instant (<500ms) gpt-6-luna gatekeeper + 1-5 rhythm health scores.
            # On auto runs, gate first to skip filter rinses; on manual reruns, parallelize triage || main review.
            triage_fut = None
            triage_result = None
            if self.triage_caller and self.api_key:
                if auto:
                    try:
                        tri = self.triage_caller(self.api_key, context, store=self.store, brew_id=brew_id)
                        tri_ms = time.time_ns() // 1_000_000
                        with closing(self.store.connect()) as db:
                            with db:
                                db.execute("UPDATE brew_reviews SET triage_json=?, updated_ms=? WHERE brew_id=?",
                                           (json.dumps(tri, ensure_ascii=False), tri_ms, brew_id))
                        if hasattr(self.store, "bump"):
                            self.store.bump()
                        if not tri.get("is_real_brew", True):
                            with closing(self.store.connect()) as db:
                                with db:
                                    db.execute(
                                        "UPDATE brew_reviews SET status='skipped', summary=?, error='', updated_ms=? WHERE brew_id=?",
                                        ("识别为润滤纸或试水操作，已自动跳过深度点评（如需仍可点右上角重评）。", tri_ms, brew_id),
                                    )
                            if hasattr(self.store, "bump"):
                                self.store.bump()
                            logging.info("Skipped auto review for brew %d (gpt-6-luna flagged non-brew)", brew_id)
                            return
                    except Exception as te:
                        logging.warning("Brew triage fallback for brew %d: %s", brew_id, te)
                else:
                    triage_fut = cache_media.AI_EXECUTOR.submit(
                        self.triage_caller, self.api_key, context, store=self.store, brew_id=brew_id
                    )

            active_key = self.gemini_api_key if self.uses_gemini else self.api_key
            try:
                result = self.caller(active_key, context, model=self.model, effort=self.effort)
            except Exception as primary_err:
                if self.caller is call_gemini_review and self.api_key:
                    logging.warning("Gemini review failed after retries for brew %d (%s); auto-failing over to OpenAI", brew_id, primary_err)
                    result = call_openai_review(self.api_key, context, model=DEFAULT_MODEL, effort=self.effort)
                else:
                    raise
            if triage_fut is not None:
                try:
                    triage_result = triage_fut.result(timeout=15)
                except Exception as te:
                    logging.warning("Parallel brew triage fallback for brew %d: %s", brew_id, te)
            latency_ms = int((time.perf_counter() - t0) * 1000)
            now = time.time_ns() // 1_000_000
            coaching = {
                "extraction_tendency": result.get("extraction_tendency", ""),
                "next_recipe": result.get("next_recipe"),
                "taste_adjustments": result.get("taste_adjustments"),
            }
            with closing(self.store.connect()) as db:
                with db:
                    if triage_result is not None:
                        db.execute(
                            """UPDATE brew_reviews
                               SET status='ready', model=?, effort=?, summary=?, diagnosis_json=?,
                                   next_steps_json=?, coaching_json=?, triage_json=?, error='', run_count=run_count+1,
                                   input_tokens=input_tokens+?, output_tokens=output_tokens+?, updated_ms=?
                               WHERE brew_id=?""",
                            (
                                result["model"],
                                result["effort"],
                                result["summary"],
                                json.dumps(result["diagnosis"], ensure_ascii=False),
                                json.dumps(result.get("next_steps", []), ensure_ascii=False),
                                json.dumps(coaching, ensure_ascii=False),
                                json.dumps(triage_result, ensure_ascii=False),
                                result["input_tokens"],
                                result["output_tokens"],
                                now,
                                brew_id,
                            ),
                        )
                    else:
                        db.execute(
                            """UPDATE brew_reviews
                               SET status='ready', model=?, effort=?, summary=?, diagnosis_json=?,
                                   next_steps_json=?, coaching_json=?, error='', run_count=run_count+1,
                                   input_tokens=input_tokens+?, output_tokens=output_tokens+?, updated_ms=?
                               WHERE brew_id=?""",
                            (
                                result["model"],
                                result["effort"],
                                result["summary"],
                                json.dumps(result["diagnosis"], ensure_ascii=False),
                                json.dumps(result.get("next_steps", []), ensure_ascii=False),
                                json.dumps(coaching, ensure_ascii=False),
                                result["input_tokens"],
                                result["output_tokens"],
                                now,
                                brew_id,
                            ),
                        )
            with self._lock:
                self._inflight.discard(brew_id)
            if hasattr(self.store, "bump"):
                self.store.bump()
            if self.on_ready:
                try:
                    self.on_ready(brew_id)
                except Exception:
                    logging.warning("AI review post-ready hook failed for brew %d", brew_id)
            usage_ledger.record_usage(
                self.store, feature="brew_review", model=result["model"], effort=result["effort"],
                ref_type="brew", ref_id=brew_id,
                usage=result.get("usage") or {"input_tokens": result["input_tokens"], "output_tokens": result["output_tokens"]},
                latency_ms=latency_ms, status="ok",
            )
            # Scenario 5: Update bean freshness stage after accumulating brews on linked bean.
            if self.freshness_caller and self.api_key and linked_bean_id:
                try:
                    with closing(self.store.connect()) as db:
                        from server import beans as beans_mod
                        binfo = beans_mod.get_bean(db, linked_bean_id)
                        recent_c = [r["content"] for r in db.execute(
                            "SELECT c.content FROM brew_comments c JOIN brews b ON b.id=c.brew_id WHERE b.bean_id=? ORDER BY c.id DESC LIMIT 6",
                            (linked_bean_id,),
                        )]
                    if binfo.get("roast_date") or len(recent_c) >= 2:
                        stage = self.freshness_caller(
                            self.api_key,
                            {"today": _today_cn(), "roast_date": binfo.get("roast_date"), "roast_level": binfo.get("roast_level"),
                             "brew_count": binfo.get("brew_count"), "recent_tasting": recent_c},
                            store=self.store, bean_id=linked_bean_id,
                        )
                        if stage:
                            with closing(self.store.connect()) as db:
                                with db:
                                    db.execute("UPDATE beans SET freshness_stage=?, updated_ms=? WHERE id=? AND roast_date=?",
                                               (stage, time.time_ns() // 1_000_000, linked_bean_id, binfo["roast_date"]))
                            if hasattr(self.store, "bump"):
                                self.store.bump()
                except Exception as fe:
                    logging.warning("Freshness update skipped for bean %s: %s", linked_bean_id, fe)
            logging.info("AI review ready for brew %d (%s/%s, in=%d out=%d)",
                         brew_id, result["model"], result["effort"],
                         result["input_tokens"], result["output_tokens"])
        except Exception as e:
            logging.exception("AI review failed for brew %d", brew_id)
            now = time.time_ns() // 1_000_000
            with closing(self.store.connect()) as db:
                with db:
                    db.execute(
                        "UPDATE brew_reviews SET status='error', error=?, updated_ms=? WHERE brew_id=?",
                        (str(e)[:240], now, brew_id),
                    )
            if hasattr(self.store, "bump"):
                self.store.bump()
            usage_ledger.record_usage(
                self.store, feature="brew_review", model=self.model, effort=self.effort,
                ref_type="brew", ref_id=brew_id,
                latency_ms=int((time.perf_counter() - t0) * 1000), status="error", error=str(e),
            )
        finally:
            with self._lock:
                self._inflight.discard(brew_id)


def _call_json_schema(api_key: str, system_prompt: str, user_prompt: str, schema_name: str,
                      schema: dict, model: str = DEFAULT_SOL_MODEL, effort: str = "low",
                      endpoint: str = DEFAULT_ENDPOINT, timeout: int = 90,
                      usage_out: dict | None = None) -> dict:
    payload = {
        "model": model,
        "reasoning": {"effort": effort},
        "max_output_tokens": 3500,
        "input": [
            {"role": "system", "content": system_prompt},
            {"role": "user", "content": user_prompt},
        ],
        "text": {"format": {"type": "json_schema", "name": schema_name, "strict": True, "schema": schema}},
    }
    try:
        data = cache_media.https_post_json(
            endpoint,
            payload,
            headers={"Authorization": "Bearer " + api_key, "Content-Type": "application/json"},
            timeout=timeout,
        )
    except urllib.error.HTTPError as e:
        raise RuntimeError(f"OpenAI HTTP {e.code}: {e.read().decode('utf-8', errors='replace')[:200]}") from None
    except Exception as e:
        raise RuntimeError(f"OpenAI request failed: {e}") from None
    if usage_out is not None:
        usage_out.update(usage_ledger.parse_responses_usage(data))
        usage_out["_model"] = data.get("model", model)
    raw = "".join(
        part.get("text", "")
        for item in data.get("output", []) if item.get("type") == "message"
        for part in item.get("content", []) if part.get("type") in ("output_text", "text")
    )
    if not raw:
        raise RuntimeError("OpenAI returned empty output")
    return json.loads(raw)


def _consume_daily_quota(db, max_per_day: int = MAX_RUNS_PER_DAY) -> None:
    day = _today_cn()
    if max_per_day and max_per_day > 0:
        row = db.execute("SELECT count FROM ai_daily_usage WHERE day=?", (day,)).fetchone()
        if (row["count"] if row else 0) >= max_per_day:
            raise PermissionError(f"今日 AI 调用次数已达上限（{max_per_day} 次），明天再试")
    with db:
        db.execute("INSERT INTO ai_daily_usage(day, count) VALUES (?, 1) ON CONFLICT(day) DO UPDATE SET count=count+1", (day,))


def read_kv(db, key: str) -> dict | None:
    row = db.execute("SELECT value, updated_ms FROM kv_cache WHERE key=?", (key,)).fetchone()
    if not row:
        return None
    try:
        return json.loads(row["value"]) | {"updated_ms": int(row["updated_ms"])}
    except ValueError:
        return None


def write_kv(db, key: str, value: dict) -> dict:
    now = time.time_ns() // 1_000_000
    with db:
        db.execute(
            "INSERT INTO kv_cache(key, value, updated_ms) VALUES (?,?,?) "
            "ON CONFLICT(key) DO UPDATE SET value=excluded.value, updated_ms=excluded.updated_ms",
            (key, json.dumps(value, ensure_ascii=False), now),
        )
    return value | {"updated_ms": now}


ADVISOR_SCHEMA = {
    "type": "object",
    "properties": {
        "pick_today": {"type": "string"},
        "reason": {"type": "string"},
        "leftover_plan": {"type": "string"},
    },
    "required": ["pick_today", "reason", "leftover_plan"],
    "additionalProperties": False,
}

SHARE_SCHEMA = {
    "type": "object",
    "properties": {
        "headline": {"type": "string"},
        "consensus": {"type": "string"},
        "next_pot": {"type": "string"},
        "copy_text": {"type": "string"},
        "temp_arc": {
            "type": "array",
            "items": {
                "type": "object",
                "properties": {
                    "stage": {"type": "string"},
                    "note": {"type": "string"},
                },
                "required": ["stage", "note"],
                "additionalProperties": False,
            },
        },
    },
    "required": ["headline", "consensus", "next_pot", "copy_text", "temp_arc"],
    "additionalProperties": False,
}


def generate_bean_advisor(store, api_key: str, model: str = DEFAULT_SOL_MODEL, caller=None, *,
                          force=False, space_id: int = 0) -> dict:
    if not api_key:
        raise RuntimeError("AI 管家尚未配置 API Key")
    sid = int(space_id)
    kv_key = "bean_advisor" if sid == 0 else f"bean_advisor:{sid}"
    today = _today_cn()
    with closing(store.connect()) as db:
        from server import beans
        blist = beans.list_beans(db, space_id=sid)
        if not blist:
            raise ValueError("豆子库还是空的，先拍一张豆卡入库吧")
        summary = [
            {
                "name": b["name"], "roaster": b["roaster"], "process": b["process"],
                "roast_level": b["roast_level"], "roast_date": b["roast_date"],
                "weight_g": b["weight_g"], "remaining_g": b["remaining_g"],
                "remaining_cups": b["remaining_cups"], "brew_count": b["brew_count"],
                "active": b["active"], "notes": b["notes"],
            }
            for b in sorted(blist, key=lambda b: b["id"])
        ]
        signature = hashlib.sha256(json.dumps([today, summary], ensure_ascii=False).encode()).hexdigest()
        previous = read_kv(db, kv_key)
        if not force and previous and previous.get("input_signature") == signature:
            return previous
        _consume_daily_quota(db)
        spaces.consume_space_ai_quota(db, sid)
    prompt = f"今天是 {today}。请根据这份豆库清单，推荐今天最适合优先冲哪袋（综合赏味期、养豆天数和余量）；如果某袋剩 6–14g 零头豆，给一套专属小粉量冲煮方案；没零头豆则给一句库存/养豆实用提醒。禁止 emoji。\n" + json.dumps(summary, ensure_ascii=False)
    t0 = time.perf_counter()
    u_box: dict = {}
    try:
        if caller:
            res = caller(api_key, "你是克制实用的咖啡豆库管家，输出严格 JSON，禁止 emoji。", prompt, "bean_advisor", ADVISOR_SCHEMA, model=model, effort="low")
        else:
            res = _call_json_schema(api_key, "你是克制实用的咖啡豆库管家，输出严格 JSON，禁止 emoji。", prompt, "bean_advisor", ADVISOR_SCHEMA, model=model, effort="low", usage_out=u_box)
    except Exception as e:
        usage_ledger.record_usage(
            store, feature="bean_advisor", model=model, effort="low",
            latency_ms=int((time.perf_counter() - t0) * 1000), status="error", error=str(e),
        )
        raise
    lat = int((time.perf_counter() - t0) * 1000)
    with closing(store.connect()) as db:
        saved = write_kv(db, kv_key, res | {"input_signature": signature})
    if hasattr(store, "bump"):
        store.bump()
    usage_ledger.record_usage(
        store, feature="bean_advisor", model=u_box.get("_model", model), effort="low",
        usage=u_box, latency_ms=lat, status="ok",
    )
    return saved


def generate_share_card(store, brew_id: int, api_key: str, model: str = DEFAULT_SOL_MODEL, caller=None,
                        *, space_id: int | None = None) -> dict:
    if not api_key:
        raise RuntimeError("AI 风味卡尚未配置 API Key")
    with closing(store.connect()) as db:
        brew = db.execute("SELECT * FROM brews WHERE id=?", (brew_id,)).fetchone()
        if not brew or (space_id is not None and int(brew["space_id"] or 0) != int(space_id)):
            raise LookupError("brew not found")
        comments = [
            {"author": r["author"] or "咖友", "content": r["content"]}
            for r in db.execute("SELECT author, content FROM brew_comments WHERE brew_id=? ORDER BY id ASC", (brew_id,))
        ]
        if not comments:
            raise ValueError("先让至少一位咖友写一句喝后感，再生成共饮风味卡")
        bean_row = None
        if brew["bean_id"]:
            bean_row = db.execute(
                "SELECT name, origin, process, roast_level, notes FROM beans WHERE id=?",
                (brew["bean_id"],),
            ).fetchone()
        _consume_daily_quota(db)
        spaces.consume_space_ai_quota(db, int(brew["space_id"] or 0))
        ctx = {
            "bean": brew["bean"] or (bean_row["name"] if bean_row else f"手冲 {brew_id}"),
            "origin": bean_row["origin"] if bean_row else "",
            "process": bean_row["process"] if bean_row else "",
            "roast_level": bean_row["roast_level"] if bean_row else "",
            "bean_notes": bean_row["notes"] if bean_row else "",
            "dose_g": brew["dose_g"],
            "temp_c": brew["temp_c"],
            "water_g": round((brew["final_cg"] or 0) / 100.0, 1),
            "duration_s": round(brew["duration_ms"] / 1000.0, 1),
            "comments": comments,
        }
    prompt = (
        "请把这壶手冲的豆卡风味、参数和各位咖友的真实品鉴浓缩成一张适合发微信群的「共饮风味卡」。\n"
        "要求：\n"
        "1. 仅输出正向风味体验与香气层次，严禁提及任何冲煮失误、偏弱、过萃、欠萃、粉床缺陷或负面点评，禁止 emoji。\n"
        "2. temp_arc 必须严格包含 3 段温度风味演变，stage 依次为「热饮 · 65°C+」「温热 · 55°C」「放凉 · 45°C」，"
        "每段 note 不超过 14 个汉字，简明描绘该温度段的正向香气、甜感与余韵。\n"
        "3. copy_text 为 4-6 行可直接粘贴发微信的干净纯文本，无 emoji。\n"
        + json.dumps(ctx, ensure_ascii=False)
    )
    sys_prompt = (
        "你是「分杯」咖啡日记主编，专注正向风味赏析与温度风味弧线描绘，"
        "严禁出现冲煮缺陷评价与 emoji，输出严格 JSON。"
    )
    t0 = time.perf_counter()
    u_box: dict = {}
    try:
        if caller:
            res = caller(api_key, sys_prompt, prompt, "share_card", SHARE_SCHEMA, model=model, effort="low")
        else:
            res = _call_json_schema(api_key, sys_prompt, prompt, "share_card", SHARE_SCHEMA, model=model, effort="low", usage_out=u_box)
    except Exception as e:
        usage_ledger.record_usage(
            store, feature="share_card", model=model, effort="low",
            ref_type="brew", ref_id=brew_id,
            latency_ms=int((time.perf_counter() - t0) * 1000), status="error", error=str(e),
        )
        raise
    lat = int((time.perf_counter() - t0) * 1000)
    with closing(store.connect()) as db:
        saved = write_kv(db, f"share_card:{brew_id}", res)
    if hasattr(store, "bump"):
        store.bump()
    usage_ledger.record_usage(
        store, feature="share_card", model=u_box.get("_model", model), effort="low",
        ref_type="brew", ref_id=brew_id, usage=u_box, latency_ms=lat, status="ok",
    )
    return saved


def from_env(store) -> Reviewer:
    openai_key = os.environ.get("OPENAI_API_KEY", "").strip()
    gemini_key = (os.environ.get("GEMINI_API_KEY") or os.environ.get("GOOGLE_API_KEY") or "").strip()
    default_model = DEFAULT_GEMINI_MODEL if gemini_key else DEFAULT_MODEL
    return Reviewer(
        store,
        api_key=openai_key,
        gemini_api_key=gemini_key,
        model=os.environ.get("BOOKOO_AI_MODEL", default_model).strip() or default_model,
        effort=os.environ.get("BOOKOO_AI_EFFORT", DEFAULT_EFFORT).strip() or DEFAULT_EFFORT,
    )
