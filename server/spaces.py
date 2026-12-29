"""Multi-space coffee bar claiming, PBKDF2 owner auth, and per-space daily AI quota guardrails."""
import hashlib
import hmac
import re
import secrets
import time
from contextlib import closing
from http.cookies import CookieError, SimpleCookie

from server import email_auth, usage_ledger

DEFAULT_DAILY_AI_LIMIT = 16
MAX_SPACES_PER_IP_HOUR = 2
SLUG_RE = re.compile(r"^[a-z0-9][a-z0-9-]{1,22}[a-z0-9]\Z")
SPACE_PREFIX_RE = re.compile(r"^/s/([a-z0-9][a-z0-9-]{1,22}[a-z0-9])(/.*)?\Z")
RESERVED_SLUGS = frozenset({
    "api", "main", "admin", "login", "logout", "static", "assets",
    "healthz", "coffee", "space", "spaces", "v1", "s", "sw", "demo",
})


class SpaceForbiddenError(Exception):
    """Raised for 403 owner-only authorization failures (distinct from 429 rate/quota limits)."""


def derive_secret(token: str) -> str:
    return hashlib.sha256(f"bookoo-space-secret:{token}".encode("utf-8")).hexdigest()


def rewrite_space_html(prefix: str, suffix: str) -> tuple[str, str]:
    """Point space-scoped HTML shell to root static bundles so Edge caches only one copy."""
    p = prefix.replace('data-poster-src="share_poster.js', 'data-poster-src="../../share_poster.js')
    p = p.replace('data-pinyin-src="pinyin_slug.js', 'data-pinyin-src="../../pinyin_slug.js')
    p = p.replace('src="bundle.js', 'src="../../bundle.js')
    s = suffix.replace('src="bundle.js', 'src="../../bundle.js')
    return p, s


def require_owner(space_id: int, is_owner: bool, msg: str = "仅吧主可以进行此项操作") -> None:
    if not is_owner:
        raise SpaceForbiddenError(msg)


def can_operate(space_id: int, is_owner: bool) -> bool:
    """Main bar (space_id == 0) keeps daily brewing/tuning/latte practice open without passcode;
    only bean catalog/stock management, destructive deletes, and space settings require owner unlock.
    Personal sub-spaces (/s/<slug>/) still keep strict owner-only isolation."""
    return bool(is_owner or int(space_id) == 0)


def require_operator(space_id: int, is_owner: bool, msg: str = "仅吧主可以进行此项操作") -> None:
    if not can_operate(space_id, is_owner):
        raise SpaceForbiddenError(msg)


def resolve_request_space(store, raw_route: str, client_id: str, cookie_header: str, secret: str, owner_header: str = ""):
    """Resolve URL prefix to (space_dict, inner_route, is_owner, redirect_slug). Raises LookupError if unknown slug."""
    slug, inner, needs_redir = parse_space_prefix(raw_route)
    if slug == "__invalid__":
        raise LookupError("space not found")
    with closing(store.connect()) as db:
        sp = get_space_by_id(db, 0) if slug is None else get_space_by_slug(db, slug)
    if not sp:
        raise LookupError("space not found")
    if needs_redir:
        return sp, inner, False, slug
    owner = is_space_owner(sp, client_id, cookie_header, secret, owner_header=owner_header)
    return sp, inner, owner, None


def _ensure_column(db, table: str, column: str, definition: str) -> None:
    cols = {r["name"] for r in db.execute(f"PRAGMA table_info({table})")}
    if column not in cols:
        db.execute(f"ALTER TABLE {table} ADD COLUMN {column} {definition}")


def initialize(db) -> None:
    now = time.time_ns() // 1_000_000
    db.executescript("""
        CREATE TABLE IF NOT EXISTS spaces (
            id INTEGER PRIMARY KEY,
            slug TEXT NOT NULL UNIQUE,
            title TEXT NOT NULL,
            subtitle TEXT NOT NULL DEFAULT '',
            owner_name TEXT NOT NULL DEFAULT '',
            owner_hash TEXT NOT NULL DEFAULT '',
            owner_client_id TEXT NOT NULL DEFAULT '',
            daily_ai_limit INTEGER NOT NULL DEFAULT 16,
            created_ms INTEGER NOT NULL,
            updated_ms INTEGER NOT NULL
        );
        CREATE TABLE IF NOT EXISTS space_ai_daily (
            space_id INTEGER NOT NULL,
            day_cn TEXT NOT NULL,
            count INTEGER NOT NULL DEFAULT 0,
            PRIMARY KEY (space_id, day_cn)
        );
        CREATE TABLE IF NOT EXISTS space_create_rate (
            id INTEGER PRIMARY KEY,
            ip_hash TEXT NOT NULL,
            created_ms INTEGER NOT NULL
        );
        CREATE TABLE IF NOT EXISTS client_errors (
            id INTEGER PRIMARY KEY,
            ts_ms INTEGER NOT NULL,
            space_id INTEGER NOT NULL DEFAULT 0,
            kind TEXT NOT NULL DEFAULT 'js_error',
            message TEXT NOT NULL DEFAULT '',
            source TEXT NOT NULL DEFAULT '',
            path TEXT NOT NULL DEFAULT '',
            ua_short TEXT NOT NULL DEFAULT '',
            ip_hash TEXT NOT NULL DEFAULT ''
        );
        CREATE TABLE IF NOT EXISTS ux_events (
            id INTEGER PRIMARY KEY,
            ts_ms INTEGER NOT NULL,
            space_id INTEGER NOT NULL DEFAULT 0,
            event TEXT NOT NULL,
            detail TEXT NOT NULL DEFAULT '',
            ua_short TEXT NOT NULL DEFAULT '',
            client_hash TEXT NOT NULL DEFAULT ''
        );
        CREATE INDEX IF NOT EXISTS idx_spaces_owner_cid ON spaces(owner_client_id) WHERE owner_client_id != '';
        CREATE INDEX IF NOT EXISTS idx_space_rate_ip ON space_create_rate(ip_hash, created_ms);
        CREATE INDEX IF NOT EXISTS idx_client_errors_ts ON client_errors(ts_ms DESC);
        CREATE INDEX IF NOT EXISTS idx_ux_events_ts ON ux_events(ts_ms DESC);
        CREATE INDEX IF NOT EXISTS idx_ux_events_space ON ux_events(space_id, ts_ms DESC);
    """)
    db.execute(
        """INSERT OR IGNORE INTO spaces(id, slug, title, subtitle, owner_name, owner_hash, owner_client_id, daily_ai_limit, created_ms, updated_ms)
           VALUES (0, 'main', '分杯', '手冲曲线日记与朋友共饮品鉴本', '', '', '', 0, ?, ?)""",
        (now, now),
    )
    for tbl in ("brews", "beans", "latte_arts"):
        _ensure_column(db, tbl, "space_id", "INTEGER NOT NULL DEFAULT 0")
    _ensure_column(db, "beans", "shared_code", "TEXT NOT NULL DEFAULT ''")
    db.execute("CREATE INDEX IF NOT EXISTS idx_brews_space_order ON brews(space_id, started_ms DESC, id DESC)")
    db.execute("CREATE INDEX IF NOT EXISTS idx_beans_space_active ON beans(space_id, active DESC, updated_ms DESC)")
    db.execute("CREATE INDEX IF NOT EXISTS idx_beans_space_created ON beans(space_id, created_ms DESC, id DESC)")
    db.execute("CREATE INDEX IF NOT EXISTS idx_beans_shared_code ON beans(shared_code) WHERE shared_code != ''")
    db.execute("CREATE INDEX IF NOT EXISTS idx_latte_space_order ON latte_arts(space_id, created_ms DESC, id DESC)")
    email_auth.initialize(db)


def parse_space_prefix(route: str) -> tuple[str | None, str, bool]:
    """Return (slug, inner_route, needs_slash_redirect). slug is None for main bar."""
    if not route.startswith("/s/"):
        return None, route, False
    m = SPACE_PREFIX_RE.fullmatch(route)
    if not m:
        return "__invalid__", route, False
    slug = m.group(1)
    rest = m.group(2)
    if rest is None:
        return slug, "/", True
    return slug, rest, False


def hash_passcode(passcode: str) -> str:
    salt = secrets.token_hex(16)
    dk = hashlib.pbkdf2_hmac("sha256", passcode.encode("utf-8"), salt.encode("ascii"), 120_000).hex()
    return f"pbkdf2_sha256$120000${salt}${dk}"


def verify_passcode(passcode: str, stored: str) -> bool:
    if not passcode or not stored or "$" not in stored:
        return False
    parts = stored.split("$")
    if len(parts) != 4 or parts[0] != "pbkdf2_sha256":
        return False
    try:
        iters = int(parts[1])
    except ValueError:
        return False
    dk = hashlib.pbkdf2_hmac("sha256", passcode.encode("utf-8"), parts[2].encode("ascii"), iters).hex()
    return hmac.compare_digest(dk, parts[3])


OWNER_COOKIE_NAME = "bookoo_space_owner"


def _sign_owner_token(space_id: int, owner_hash: str, secret: str) -> str:
    msg = f"space-owner:{int(space_id)}:{owner_hash[:24]}".encode("utf-8")
    return hmac.new(secret.encode("utf-8"), msg, hashlib.sha256).hexdigest()[:32]


def _parse_owner_token_str(raw: str) -> dict[int, str]:
    out: dict[int, str] = {}
    for part in str(raw or "").split(","):
        if ":" in part:
            sid_s, tok = part.strip().split(":", 1)
            tok = tok.strip()
            if sid_s.isdigit() and tok and len(tok) <= 64:
                out[int(sid_s)] = tok
    return out


def _parse_owner_cookie(cookie_header: str) -> dict[int, str]:
    if not cookie_header:
        return {}
    try:
        c = SimpleCookie()
        c.load(cookie_header)
        raw = c[OWNER_COOKIE_NAME].value if OWNER_COOKIE_NAME in c else ""
        return _parse_owner_token_str(raw)
    except CookieError:
        return {}


def owner_token_for(space: dict, secret: str) -> str:
    owner_hash = (space or {}).get("owner_hash") or ""
    if not owner_hash or not secret:
        return ""
    sid = int(space["id"])
    return f"{sid}:{_sign_owner_token(sid, owner_hash, secret)}"


def heal_owner_cookie(space: dict, is_owner: bool, cookie_header: str, secret: str,
                      *, client_id: str = "", owner_header: str = "") -> str | None:
    """Re-issue the 1-year owner cookie only when ownership was recovered via X-Guest-Id or X-Space-Owner."""
    if not is_owner or not space or not secret:
        return None
    owner_hash = space.get("owner_hash") or ""
    if not owner_hash:
        return None
    sid = int(space["id"])
    expected = _sign_owner_token(sid, owner_hash, secret)
    existing = _parse_owner_cookie(cookie_header).get(sid)
    if existing and hmac.compare_digest(existing, expected):
        return None
    via_client = bool(sid > 0 and client_id and space.get("owner_client_id")
                      and hmac.compare_digest(client_id, space["owner_client_id"]))
    hdr_tok = _parse_owner_token_str(owner_header).get(sid) if owner_header else None
    via_hdr = bool(hdr_tok and hmac.compare_digest(hdr_tok, expected))
    if not (via_client or via_hdr):
        return None
    return make_owner_cookie(sid, owner_hash, secret, cookie_header)


def make_owner_cookie(space_id: int, owner_hash: str, secret: str, existing_cookie_header: str = "") -> str:
    tokens = _parse_owner_cookie(existing_cookie_header)
    tokens[int(space_id)] = _sign_owner_token(space_id, owner_hash, secret)
    items = list(tokens.items())[-4:]
    val = ",".join(f"{k}:{v}" for k, v in items)
    return f"{OWNER_COOKIE_NAME}={val}; Path=/; Max-Age=31536000; HttpOnly; SameSite=Lax"


def make_clear_owner_cookie(space_id: int, existing_cookie_header: str = "") -> str:
    tokens = _parse_owner_cookie(existing_cookie_header)
    tokens.pop(int(space_id), None)
    if not tokens:
        return f"{OWNER_COOKIE_NAME}=; Path=/; Max-Age=0; HttpOnly; SameSite=Lax"
    items = list(tokens.items())[-4:]
    val = ",".join(f"{k}:{v}" for k, v in items)
    return f"{OWNER_COOKIE_NAME}={val}; Path=/; Max-Age=31536000; HttpOnly; SameSite=Lax"


def set_main_passcode(db, passcode: str) -> None:
    """Configure (or clear when empty) the owner passcode for main bar (space_id=0)."""
    clean = str(passcode or "").strip()
    pw_hash = hash_passcode(clean) if clean else ""
    now = time.time_ns() // 1_000_000
    with db:
        db.execute("UPDATE spaces SET owner_hash=?, updated_ms=? WHERE id=0", (pw_hash, now))


def is_space_owner(space: dict, client_id: str, cookie_header: str, secret: str, owner_header: str = "") -> bool:
    sid = int(space["id"])
    owner_hash = space.get("owner_hash") or ""
    if sid == 0 and not owner_hash:
        return True
    if sid > 0 and cookie_header and secret:
        uid = email_auth.parse_user_id(cookie_header, secret)
        if uid > 0 and int(space.get("owner_user_id") or 0) == uid:
            return True
    if sid > 0 and client_id and space.get("owner_client_id") and hmac.compare_digest(client_id, space["owner_client_id"]):
        return True
    if owner_hash:
        expected = _sign_owner_token(sid, owner_hash, secret)
        for src in (cookie_header, owner_header):
            if not src:
                continue
            tokens = _parse_owner_cookie(src) if src is cookie_header else _parse_owner_token_str(src)
            tok = tokens.get(sid)
            if tok and hmac.compare_digest(tok, expected):
                return True
    return False


def get_space_by_slug(db, slug: str) -> dict | None:
    if not slug or slug == "__invalid__":
        return None
    row = db.execute("SELECT * FROM spaces WHERE slug=?", (slug,)).fetchone()
    return dict(row) if row else None


def get_space_by_id(db, space_id: int) -> dict | None:
    row = db.execute("SELECT * FROM spaces WHERE id=?", (int(space_id),)).fetchone()
    return dict(row) if row else None


def get_space_by_owner(db, client_id: str) -> dict | None:
    if not client_id:
        return None
    row = db.execute("SELECT * FROM spaces WHERE id > 0 AND owner_client_id=? ORDER BY id ASC LIMIT 1", (client_id,)).fetchone()
    return dict(row) if row else None


def get_my_space(db, client_id: str, cookie_header: str, secret: str, owner_header: str = "") -> dict | None:
    if cookie_header and secret:
        uid = email_auth.parse_user_id(cookie_header, secret)
        if uid > 0:
            row = db.execute("SELECT id, slug, title FROM spaces WHERE id > 0 AND owner_user_id=? ORDER BY id ASC LIMIT 1", (uid,)).fetchone()
            if row:
                return {"id": int(row["id"]), "slug": row["slug"], "title": row["title"]}
    sp = get_space_by_owner(db, client_id)
    if sp:
        return {"id": int(sp["id"]), "slug": sp["slug"], "title": sp["title"]}
    merged = {**_parse_owner_token_str(owner_header), **_parse_owner_cookie(cookie_header)}
    for sid, tok in reversed(list(merged.items())):
        if int(sid) == 0:
            continue
        row = get_space_by_id(db, sid)
        if row and row.get("owner_hash") and hmac.compare_digest(tok, _sign_owner_token(sid, row["owner_hash"], secret)):
            return {"id": sid, "slug": row["slug"], "title": row["title"]}
    return None


def get_ai_quota(db, space_id: int, limit_override: int | None = None) -> dict:
    sid = int(space_id)
    if limit_override is None:
        row = db.execute("SELECT daily_ai_limit FROM spaces WHERE id=?", (sid,)).fetchone()
        lim = int(row["daily_ai_limit"]) if row else (0 if sid == 0 else DEFAULT_DAILY_AI_LIMIT)
    else:
        lim = int(limit_override)
    day = usage_ledger._today_cn()
    urow = db.execute("SELECT count FROM space_ai_daily WHERE space_id=? AND day_cn=?", (sid, day)).fetchone()
    used = int(urow["count"]) if urow else 0
    if lim <= 0:
        return {"used": used, "limit": 0, "remaining": None, "unlimited": True}
    return {"used": used, "limit": lim, "remaining": max(0, lim - used), "unlimited": False}


def consume_space_ai_quota(db, space_id: int) -> dict:
    """Atomically check & increment per-space daily AI quota. Raises PermissionError if exhausted."""
    sid = int(space_id)
    row = db.execute("SELECT daily_ai_limit FROM spaces WHERE id=?", (sid,)).fetchone()
    lim = int(row["daily_ai_limit"]) if row else (0 if sid == 0 else DEFAULT_DAILY_AI_LIMIT)
    day = usage_ledger._today_cn()
    urow = db.execute("SELECT count FROM space_ai_daily WHERE space_id=? AND day_cn=?", (sid, day)).fetchone()
    used = int(urow["count"]) if urow else 0
    if lim > 0 and used >= lim:
        raise PermissionError(
            f"今日吧台免费 AI 点评次数已用完（{used}/{lim}），明天自动恢复；录杯、计时与晒图不受影响"
        )
    with db:
        db.execute(
            """INSERT INTO space_ai_daily(space_id, day_cn, count) VALUES (?, ?, 1)
               ON CONFLICT(space_id, day_cn) DO UPDATE SET count = count + 1""",
            (sid, day),
        )
    return get_ai_quota(db, sid, limit_override=lim)


def public_space(db, space: dict, *, is_owner: bool) -> dict:
    sid = int(space["id"])
    return {
        "id": sid,
        "slug": space["slug"],
        "title": space["title"],
        "subtitle": space["subtitle"] or "",
        "owner_name": space["owner_name"] or "",
        "is_main": sid == 0,
        "is_owner": bool(is_owner),
        "has_lock": bool(space.get("owner_hash")),
        "url": "./" if sid == 0 else f"./s/{space['slug']}/",
        "ai_quota": get_ai_quota(db, sid, limit_override=int(space.get("daily_ai_limit") or 0)),
        "created_ms": int(space["created_ms"]),
    }


def _clean_slug(raw: str) -> str:
    s = str(raw or "").strip().lower()
    if not SLUG_RE.fullmatch(s) or "--" in s:
        raise ValueError("网址代号需为 3–24 位小写字母、数字或连字符（首尾须为字母或数字）")
    if s in RESERVED_SLUGS:
        raise ValueError("该网址代号为系统保留词，请换一个")
    return s


def create_space(db, body: dict, *, client_id: str, ip_raw: str, secret: str,
                 cookie_header: str = "") -> tuple[dict, str]:
    if not isinstance(body, dict):
        raise ValueError("参数格式不正确")
    owner_uid = email_auth.parse_user_id(cookie_header, secret) if (cookie_header and secret) else 0
    existing_mine = get_space_by_owner(db, client_id)
    if not existing_mine and owner_uid > 0:
        row = db.execute(
            "SELECT * FROM spaces WHERE id > 0 AND owner_user_id=? ORDER BY id ASC LIMIT 1",
            (owner_uid,),
        ).fetchone()
        existing_mine = dict(row) if row else None
    if existing_mine:
        raise ValueError(f"你已经认领过「{existing_mine['title']}」吧台（/s/{existing_mine['slug']}/），每人限认领 1 间")
    slug = _clean_slug(body.get("slug", ""))
    title = str(body.get("title") or "").strip()[:30]
    if len(title) < 2:
        raise ValueError("吧台名称至少填写 2 个字")
    subtitle = str(body.get("subtitle") or "").strip()[:80]
    owner_name = str(body.get("owner_name") or "").strip()[:30]
    passcode = str(body.get("passcode") or "").strip()
    if len(passcode) < 4 or len(passcode) > 40:
        raise ValueError("管理口令需为 4–40 位字符，用于换设备找回吧主权限")
    if db.execute("SELECT 1 FROM spaces WHERE slug=?", (slug,)).fetchone():
        raise ValueError("这个网址代号已被认领，请换一个试试")

    now = time.time_ns() // 1_000_000
    ip_hash = hashlib.sha256((ip_raw or "local").encode("utf-8")).hexdigest()[:24]
    hour_ago = now - 3_600_000
    recent_cnt = db.execute(
        "SELECT count(*) FROM space_create_rate WHERE ip_hash=? AND created_ms>=?",
        (ip_hash, hour_ago),
    ).fetchone()[0]
    if recent_cnt >= MAX_SPACES_PER_IP_HOUR:
        raise PermissionError("当前网络创建吧台过于频繁，请 1 小时后再试")

    pw_hash = hash_passcode(passcode)
    with db:
        cur = db.execute(
            """INSERT INTO spaces(slug, title, subtitle, owner_name, owner_hash, owner_client_id, owner_user_id, daily_ai_limit, created_ms, updated_ms)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)""",
            (slug, title, subtitle, owner_name, pw_hash, client_id[:64], int(owner_uid), DEFAULT_DAILY_AI_LIMIT, now, now),
        )
        sid = int(cur.lastrowid)
        db.execute("INSERT INTO space_create_rate(ip_hash, created_ms) VALUES (?, ?)", (ip_hash, now))
        db.execute("DELETE FROM space_create_rate WHERE created_ms < ?", (now - 86_400_000,))
    sp = get_space_by_id(db, sid)
    cookie = make_owner_cookie(sid, pw_hash, secret, cookie_header)
    return public_space(db, sp, is_owner=True), cookie


def unlock_space(db, space: dict, passcode: str, *, secret: str, cookie_header: str = "") -> tuple[dict, str]:
    sid = int(space["id"])
    owner_hash = space.get("owner_hash") or ""
    if sid == 0 and not owner_hash:
        return public_space(db, space, is_owner=True), ""
    if not verify_passcode(str(passcode or "").strip(), owner_hash):
        raise SpaceForbiddenError("口令不正确")
    cookie = make_owner_cookie(sid, owner_hash, secret, cookie_header)
    return public_space(db, space, is_owner=True), cookie


def lock_space(db, space: dict, *, cookie_header: str = "") -> tuple[dict, str]:
    sid = int(space["id"])
    cookie = make_clear_owner_cookie(sid, cookie_header)
    still_owner = (sid == 0 and not (space.get("owner_hash") or ""))
    return public_space(db, space, is_owner=still_owner), cookie


def update_space_settings(db, space_id: int, body: dict) -> dict:
    sid = int(space_id)
    if sid == 0:
        raise ValueError("主吧台基础信息暂不支持在线改名")
    if not isinstance(body, dict) or not body or set(body) - {"title", "subtitle", "owner_name"}:
        raise ValueError("参数格式不正确")
    updates: dict = {}
    if "title" in body:
        t = str(body["title"] or "").strip()[:30]
        if len(t) < 2:
            raise ValueError("吧台名称至少 2 个字")
        updates["title"] = t
    if "subtitle" in body:
        updates["subtitle"] = str(body["subtitle"] or "").strip()[:80]
    if "owner_name" in body:
        updates["owner_name"] = str(body["owner_name"] or "").strip()[:30]
    updates["updated_ms"] = time.time_ns() // 1_000_000
    with db:
        db.execute(
            "UPDATE spaces SET " + ",".join(f"{k}=?" for k in updates) + " WHERE id=?",
            (*updates.values(), sid),
        )
    sp = get_space_by_id(db, sid)
    return public_space(db, sp, is_owner=True)


def _short_ua(ua: str) -> str:
    s = str(ua or "")
    if "MicroMessenger" in s:
        return "iOS-WeChat" if ("iPhone" in s or "iPad" in s) else "WeChat"
    if "iPhone" in s or "iPad" in s:
        return "iOS-Safari" if "Safari" in s and "CriOS" not in s else "iOS-Browser"
    if "Android" in s:
        return "Android-Chrome" if "Chrome" in s else "Android-Browser"
    if "Edg/" in s:
        return "Desktop-Edge"
    if "Chrome/" in s:
        return "Desktop-Chrome"
    if "Safari/" in s:
        return "Desktop-Safari"
    return (s[:40] or "unknown").strip()


_ERR_SLUG_REDACT_RE = re.compile(r"/s/[a-z0-9][a-z0-9-]{0,30}(?=/|$)", re.IGNORECASE)


def record_client_error(db, space_id: int, body: dict, *, ua: str = "", ip_raw: str = "") -> dict | None:
    """Persist a sanitized, rate-limited frontend error event (no PII or personal slugs, capped at 500 rows)."""
    if not isinstance(body, dict):
        raise ValueError("invalid error payload")
    kind = re.sub(r"[^a-z0-9_-]", "", str(body.get("kind") or "js_error").lower())[:24] or "js_error"
    message = _ERR_SLUG_REDACT_RE.sub("/s/[bar]", re.sub(r"\s+", " ", str(body.get("message") or "")).strip())[:240]
    if not message:
        return None
    source = _ERR_SLUG_REDACT_RE.sub("/s/[bar]", re.sub(r"\s+", " ", str(body.get("source") or "")).strip())[:120]
    path = _ERR_SLUG_REDACT_RE.sub("/s/[bar]", re.sub(r"\s+", "", str(body.get("path") or "")).strip())[:80]
    ua_short = _short_ua(ua)
    ip_hash = hashlib.sha256((ip_raw or "local").encode("utf-8")).hexdigest()[:16]
    now = time.time_ns() // 1_000_000
    recent = db.execute(
        "SELECT count(*) FROM client_errors WHERE ip_hash=? AND ts_ms>=?",
        (ip_hash, now - 60_000),
    ).fetchone()[0]
    if recent >= 10:
        return None
    with db:
        db.execute(
            """INSERT INTO client_errors(ts_ms, space_id, kind, message, source, path, ua_short, ip_hash)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?)""",
            (now, int(space_id), kind, message, source, path, ua_short, ip_hash),
        )
        db.execute(
            "DELETE FROM client_errors WHERE id NOT IN (SELECT id FROM client_errors ORDER BY id DESC LIMIT 500)"
        )
    return {"space_id": int(space_id), "kind": kind, "message": message, "source": source, "path": path, "ua": ua_short}


ALLOWED_UX_EVENTS = frozenset({
    "page_open", "bar_claim_open", "bar_claim_ok", "bar_claim_err",
    "timer_open", "timer_abandon", "brew_save",
    "bean_scan_open", "bean_scan_ok", "bean_scan_cancel", "bean_scan_err",
    "share_open", "share_send", "share_save", "share_copy",
    "role_switch", "tasting_submit", "blind_reveal",
    "shared_bean_open", "shared_bean_share", "shared_bean_import",
})


def record_ux_event(db, space_id: int, body: dict, *, ua: str = "", client_id: str = "", ip_raw: str = "") -> dict | None:
    """Persist a zero-PII product funnel telemetry event (rate-limited, capped at 3000 rows)."""
    if not isinstance(body, dict):
        raise ValueError("invalid event payload")
    event = re.sub(r"[^a-z0-9_-]", "", str(body.get("event") or "").lower())[:32]
    if event not in ALLOWED_UX_EVENTS:
        return None
    detail = _ERR_SLUG_REDACT_RE.sub("/s/[bar]", re.sub(r"\s+", " ", str(body.get("detail") or "")).strip())[:80]
    ua_short = _short_ua(ua)
    seed = (client_id or ip_raw or "anon")[:64]
    client_hash = hashlib.sha256(seed.encode("utf-8")).hexdigest()[:12]
    now = time.time_ns() // 1_000_000
    recent = db.execute(
        "SELECT count(*) FROM ux_events WHERE client_hash=? AND ts_ms>=?",
        (client_hash, now - 60_000),
    ).fetchone()[0]
    if recent >= 60:
        return None
    with db:
        db.execute(
            """INSERT INTO ux_events(ts_ms, space_id, event, detail, ua_short, client_hash)
               VALUES (?, ?, ?, ?, ?, ?)""",
            (now, int(space_id), event, detail, ua_short, client_hash),
        )
        db.execute(
            "DELETE FROM ux_events WHERE id NOT IN (SELECT id FROM ux_events ORDER BY id DESC LIMIT 3000)"
        )
    return {"space_id": int(space_id), "event": event, "detail": detail, "ua": ua_short}


def handle_space_post(
    store,
    route: str,
    body,
    *,
    space: dict,
    client_id: str,
    ip_raw: str,
    is_owner: bool,
    secret: str,
    cookie_header: str = "",
) -> tuple[dict, str | None] | None:
    """Handle POST /api/spaces, /api/space/unlock, /api/space/settings."""
    if route == "/api/spaces":
        with closing(store.connect()) as db:
            created, cookie = create_space(db, body, client_id=client_id, ip_raw=ip_raw,
                                           secret=secret, cookie_header=cookie_header)
            sp_row = get_space_by_id(db, int(created["id"]))
        store.bump()
        rel_url = f"../{created['slug']}/" if int(space["id"]) > 0 else f"./s/{created['slug']}/"
        return {"space": created, "url": rel_url, "owner_token": owner_token_for(sp_row, secret)}, cookie

    if route == "/api/space/unlock":
        if not isinstance(body, dict):
            raise ValueError("参数格式不正确")
        with closing(store.connect()) as db:
            sp = get_space_by_id(db, int(space["id"]))
            if not sp:
                raise LookupError("吧台不存在")
            pub, cookie = unlock_space(db, sp, body.get("passcode", ""), secret=secret, cookie_header=cookie_header)
        return {"ok": True, "space": pub, "owner_token": owner_token_for(sp, secret)}, cookie or None

    if route == "/api/space/lock":
        with closing(store.connect()) as db:
            sp = get_space_by_id(db, int(space["id"]))
            if not sp:
                raise LookupError("吧台不存在")
            pub, cookie = lock_space(db, sp, cookie_header=cookie_header)
        return {"ok": True, "space": pub}, cookie or None

    if route == "/api/space/settings":
        require_owner(int(space["id"]), is_owner, "仅吧主可以修改吧台设置")
        with closing(store.connect()) as db:
            pub = update_space_settings(db, int(space["id"]), body)
        store.bump()
        return {"ok": True, "space": pub}, None

    return None
