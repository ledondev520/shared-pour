"""Unified AI usage & cost ledger (SQLite ai_usage_log + append-only JSONL + pricing calculator)."""
import datetime as dt
import json
import logging
import threading
import time
from contextlib import closing
from pathlib import Path

TZ_CN = dt.timezone(dt.timedelta(hours=8))
_JSONL_LOCK = threading.Lock()

# Official list rates per 1M tokens (USD), verified 2026-12-06.
TEXT_PRICING_PER_1M: dict[str, tuple[float, float, float]] = {
    # model_prefix: (input, cached_input, output)
    "gemini-4-neon": (3.00, 0.15, 15.00),
    "gpt-6.2-astra": (8.00, 0.40, 40.00),
    "gpt-6.2-sol": (2.00, 0.10, 10.00),
    "gpt-6-luna": (0.10, 0.01, 0.00),
    "gpt-5.6-luna": (0.10, 0.01, 0.00),
}

IMAGE_PRICING_PER_1M: dict[str, tuple[float, float, float, float]] = {
    # model_prefix: (text_in, cached_in, image_in, image_out)
    "gpt-image-2.6": (5.00, 1.25, 8.00, 30.00),
    "gpt-image-2.5": (5.00, 1.25, 8.00, 30.00),
    "gpt-image-2": (5.00, 1.25, 8.00, 30.00),
}


def _today_cn(ts_ms: int | None = None) -> str:
    t = dt.datetime.fromtimestamp((ts_ms or int(time.time() * 1000)) / 1000.0, tz=TZ_CN)
    return t.strftime("%Y-%m-%d")


def _lookup_text_rates(model: str) -> tuple[float, float, float]:
    m = (model or "").lower()
    for prefix, rates in TEXT_PRICING_PER_1M.items():
        if m.startswith(prefix):
            return rates
    return (2.00, 0.10, 10.00)


def _lookup_image_rates(model: str) -> tuple[float, float, float, float]:
    m = (model or "").lower()
    for prefix, rates in IMAGE_PRICING_PER_1M.items():
        if m.startswith(prefix):
            return rates
    return (5.00, 1.25, 8.00, 30.00)


def compute_cost_usd(
    model: str,
    input_tokens: int = 0,
    cached_input_tokens: int = 0,
    output_tokens: int = 0,
    image_input_tokens: int = 0,
    image_output_tokens: int = 0,
) -> float:
    m = (model or "").lower()
    if m.startswith("gpt-image-"):
        t_in, c_in, i_in, i_out = _lookup_image_rates(m)
        billable_text = max(0, input_tokens - cached_input_tokens)
        usd = (
            billable_text * t_in
            + cached_input_tokens * c_in
            + image_input_tokens * i_in
            + image_output_tokens * i_out
        ) / 1_000_000.0
        return round(usd, 6)
    r_in, r_cached, r_out = _lookup_text_rates(m)
    billable_in = max(0, input_tokens - cached_input_tokens)
    usd = (billable_in * r_in + cached_input_tokens * r_cached + output_tokens * r_out) / 1_000_000.0
    return round(usd, 6)


def parse_responses_usage(data: dict) -> dict[str, int]:
    u = data.get("usage") or {}
    in_det = u.get("input_tokens_details") or {}
    return {
        "input_tokens": int(u.get("input_tokens") or u.get("total_tokens") or 0),
        "cached_input_tokens": int(in_det.get("cached_tokens") or 0),
        "output_tokens": int(u.get("output_tokens") or 0),
        "image_input_tokens": 0,
        "image_output_tokens": 0,
    }


def parse_gemini_usage(data: dict) -> dict[str, int]:
    """Parse Gemini generateContent usageMetadata (billable output includes thinking tokens)."""
    u = data.get("usageMetadata") or {}
    in_tok = int(u.get("promptTokenCount") or 0)
    cached = int(u.get("cachedContentTokenCount") or 0)
    cand_tok = int(u.get("candidatesTokenCount") or 0)
    think_tok = int(u.get("thoughtsTokenCount") or 0)
    return {
        "input_tokens": in_tok,
        "cached_input_tokens": cached,
        "output_tokens": cand_tok + think_tok,
        "image_input_tokens": 0,
        "image_output_tokens": 0,
    }


def parse_image_usage(data: dict) -> dict[str, int]:
    u = data.get("usage") or {}
    in_det = u.get("input_tokens_details") or {}
    out_det = u.get("output_tokens_details") or {}
    text_in = int(in_det.get("text_tokens") or 0)
    img_in = int(in_det.get("image_tokens") or 0)
    if text_in == 0 and img_in == 0:
        text_in = int(u.get("input_tokens") or 0)
    img_out = int(out_det.get("image_tokens") or u.get("output_tokens") or 0)
    return {
        "input_tokens": text_in,
        "cached_input_tokens": int(in_det.get("cached_tokens") or 0),
        "output_tokens": 0,
        "image_input_tokens": img_in,
        "image_output_tokens": img_out,
    }


def initialize_table(db) -> None:
    db.executescript("""
        CREATE TABLE IF NOT EXISTS ai_usage_log (
            id INTEGER PRIMARY KEY,
            ts_ms INTEGER NOT NULL,
            day_cn TEXT NOT NULL,
            provider TEXT NOT NULL DEFAULT 'openai',
            model TEXT NOT NULL,
            effort TEXT NOT NULL DEFAULT '',
            feature TEXT NOT NULL,
            ref_type TEXT NOT NULL DEFAULT '',
            ref_id INTEGER,
            input_tokens INTEGER NOT NULL DEFAULT 0,
            cached_input_tokens INTEGER NOT NULL DEFAULT 0,
            output_tokens INTEGER NOT NULL DEFAULT 0,
            image_input_tokens INTEGER NOT NULL DEFAULT 0,
            image_output_tokens INTEGER NOT NULL DEFAULT 0,
            cost_usd REAL NOT NULL DEFAULT 0,
            latency_ms INTEGER NOT NULL DEFAULT 0,
            status TEXT NOT NULL DEFAULT 'ok',
            error TEXT NOT NULL DEFAULT '',
            is_backfill INTEGER NOT NULL DEFAULT 0
        );
        CREATE INDEX IF NOT EXISTS idx_ai_usage_day ON ai_usage_log(day_cn, id DESC);
        CREATE INDEX IF NOT EXISTS idx_ai_usage_feature ON ai_usage_log(feature, id DESC);
    """)


def record_usage(
    store,
    *,
    feature: str,
    model: str,
    effort: str = "",
    provider: str | None = None,
    ref_type: str = "",
    ref_id: int | None = None,
    usage: dict[str, int] | None = None,
    latency_ms: int = 0,
    status: str = "ok",
    error: str = "",
    ts_ms: int | None = None,
    is_backfill: int = 0,
) -> dict:
    if store is None:
        return {}
    if not provider:
        provider = "google" if (model or "").lower().startswith("gemini") else "openai"
    u = usage or {}
    now = ts_ms or (time.time_ns() // 1_000_000)
    day = _today_cn(now)
    in_t = int(u.get("input_tokens") or 0)
    c_in = int(u.get("cached_input_tokens") or 0)
    out_t = int(u.get("output_tokens") or 0)
    img_in = int(u.get("image_input_tokens") or 0)
    img_out = int(u.get("image_output_tokens") or 0)
    cost = compute_cost_usd(model, in_t, c_in, out_t, img_in, img_out)
    entry = {
        "ts_ms": now, "day_cn": day, "provider": provider, "model": model, "effort": effort,
        "feature": feature, "ref_type": ref_type, "ref_id": ref_id,
        "input_tokens": in_t, "cached_input_tokens": c_in, "output_tokens": out_t,
        "image_input_tokens": img_in, "image_output_tokens": img_out,
        "cost_usd": cost, "latency_ms": int(latency_ms or 0),
        "status": status, "error": str(error or "")[:240], "is_backfill": int(is_backfill),
    }
    try:
        with closing(store.connect()) as db:
            with db:
                cur = db.execute(
                    """INSERT INTO ai_usage_log(
                        ts_ms, day_cn, provider, model, effort, feature, ref_type, ref_id,
                        input_tokens, cached_input_tokens, output_tokens,
                        image_input_tokens, image_output_tokens, cost_usd,
                        latency_ms, status, error, is_backfill
                    ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)""",
                    (
                        now, day, provider, model, effort, feature, ref_type, ref_id,
                        in_t, c_in, out_t, img_in, img_out, cost,
                        int(latency_ms or 0), status, entry["error"], int(is_backfill),
                    ),
                )
                entry["id"] = cur.lastrowid
    except Exception:
        logging.exception("Failed to write ai_usage_log row")
    try:
        jpath = Path(store.path).parent / "ai_usage.jsonl"
        line = json.dumps(entry, ensure_ascii=False, separators=(",", ":")) + "\n"
        with _JSONL_LOCK:
            with jpath.open("a", encoding="utf-8") as fh:
                fh.write(line)
    except OSError:
        logging.exception("Failed to append ai_usage.jsonl")
    return entry


def backfill_legacy_reviews(store) -> int:
    """One-time idempotent backfill of cumulative brew_reviews tokens predating ai_usage_log."""
    with closing(store.connect()) as db:
        if db.execute("SELECT 1 FROM ai_usage_log WHERE is_backfill=1 LIMIT 1").fetchone():
            return 0
        rows = db.execute(
            "SELECT brew_id, model, effort, input_tokens, output_tokens, updated_ms "
            "FROM brew_reviews WHERE input_tokens > 0 OR output_tokens > 0 ORDER BY brew_id ASC"
        ).fetchall()
    added = 0
    for r in rows:
        record_usage(
            store,
            feature="brew_review",
            model=r["model"] or "gpt-6.2-astra",
            effort=r["effort"] or "high",
            ref_type="brew",
            ref_id=r["brew_id"],
            usage={"input_tokens": r["input_tokens"], "output_tokens": r["output_tokens"]},
            ts_ms=int(r["updated_ms"] or (time.time_ns() // 1_000_000)),
            status="ok",
            error="historical_backfill",
            is_backfill=1,
        )
        added += 1
    return added


def usage_summary(db, limit: int = 50) -> dict:
    today = _today_cn()
    month = today[:7]

    def agg(where: str = "", params: tuple = ()) -> dict:
        r = db.execute(
            f"""SELECT count(*) AS calls,
                       COALESCE(SUM(CASE WHEN status='ok' THEN 1 ELSE 0 END), 0) AS ok_calls,
                       COALESCE(SUM(input_tokens), 0) AS input_tokens,
                       COALESCE(SUM(cached_input_tokens), 0) AS cached_input_tokens,
                       COALESCE(SUM(output_tokens), 0) AS output_tokens,
                       COALESCE(SUM(image_input_tokens), 0) AS image_input_tokens,
                       COALESCE(SUM(image_output_tokens), 0) AS image_output_tokens,
                       ROUND(COALESCE(SUM(cost_usd), 0), 6) AS cost_usd
                FROM ai_usage_log {where}""",
            params,
        ).fetchone()
        return dict(r)

    by_feature = [
        dict(r)
        for r in db.execute(
            """SELECT feature, count(*) AS calls,
                      COALESCE(SUM(input_tokens + image_input_tokens), 0) AS in_tokens,
                      COALESCE(SUM(output_tokens + image_output_tokens), 0) AS out_tokens,
                      ROUND(COALESCE(SUM(cost_usd), 0), 6) AS cost_usd
               FROM ai_usage_log GROUP BY feature ORDER BY cost_usd DESC, calls DESC"""
        )
    ]
    by_model = [
        dict(r)
        for r in db.execute(
            """SELECT model, count(*) AS calls,
                      COALESCE(SUM(input_tokens + image_input_tokens), 0) AS in_tokens,
                      COALESCE(SUM(output_tokens + image_output_tokens), 0) AS out_tokens,
                      ROUND(COALESCE(SUM(cost_usd), 0), 6) AS cost_usd
               FROM ai_usage_log GROUP BY model ORDER BY cost_usd DESC, calls DESC"""
        )
    ]
    recent = [
        dict(r)
        for r in db.execute(
            "SELECT * FROM ai_usage_log ORDER BY ts_ms DESC, id DESC LIMIT ?", (int(limit),)
        )
    ]
    return {
        "today_cn": today,
        "month_cn": month,
        "today": agg("WHERE day_cn=?", (today,)),
        "month": agg("WHERE day_cn LIKE ?", (month + "-%",)),
        "total": agg(),
        "by_feature": by_feature,
        "by_model": by_model,
        "recent": recent,
        "note": "含 4 杯历史主点评 token 回填；账本上线前约 4 次豆卡识卡/插画调用未记录 token，以 OpenAI 官方账单为准。",
    }
