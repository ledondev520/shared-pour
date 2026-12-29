"""Optional, feature-flagged email verification code auth & cross-device data migration.

Disabled by default in production (`BOOKOO_EMAIL_AUTH=1` to enable). Keeps daily browsing
completely login-free while reserving clean seams for cross-device identity & bar ownership."""
import hashlib
import hmac
import logging
import os
import re
import secrets
import smtplib
import time
from email.message import EmailMessage
from http.cookies import CookieError, SimpleCookie

EMAIL_RE = re.compile(r"^[a-z0-9._%+-]{1,64}@[a-z0-9.-]{1,190}\.[a-z]{2,24}\Z")
CODE_RE = re.compile(r"^[0-9]{6}\Z")
USER_COOKIE_NAME = "bookoo_user_session"
CODE_TTL_MS = 10 * 60 * 1000
MAX_CODE_ATTEMPTS = 5
MAX_REQUESTS_PER_EMAIL_HOUR = 5
MAX_REQUESTS_PER_IP_HOUR = 15
SESSION_MAX_AGE_S = 365 * 24 * 3600


def _ensure_column(db, table: str, column: str, definition: str) -> None:
    cols = {r["name"] for r in db.execute(f"PRAGMA table_info({table})")}
    if column not in cols:
        db.execute(f"ALTER TABLE {table} ADD COLUMN {column} {definition}")


def initialize(db) -> None:
    db.executescript("""
        CREATE TABLE IF NOT EXISTS users (
            id INTEGER PRIMARY KEY,
            email TEXT NOT NULL UNIQUE,
            nickname TEXT NOT NULL DEFAULT '',
            created_ms INTEGER NOT NULL,
            updated_ms INTEGER NOT NULL
        );
        CREATE TABLE IF NOT EXISTS email_codes (
            id INTEGER PRIMARY KEY,
            email TEXT NOT NULL,
            code_hash TEXT NOT NULL,
            client_id TEXT NOT NULL DEFAULT '',
            ip_hash TEXT NOT NULL DEFAULT '',
            attempts INTEGER NOT NULL DEFAULT 0,
            expires_ms INTEGER NOT NULL,
            used_ms INTEGER NOT NULL DEFAULT 0,
            created_ms INTEGER NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_email_codes_lookup ON email_codes(email, created_ms DESC);
        CREATE INDEX IF NOT EXISTS idx_email_codes_ip ON email_codes(ip_hash, created_ms DESC);
    """)
    _ensure_column(db, "guests", "user_id", "INTEGER NOT NULL DEFAULT 0")
    _ensure_column(db, "spaces", "owner_user_id", "INTEGER NOT NULL DEFAULT 0")
    _ensure_column(db, "brew_comments", "user_id", "INTEGER NOT NULL DEFAULT 0")
    db.execute("CREATE INDEX IF NOT EXISTS idx_guests_user ON guests(user_id) WHERE user_id > 0")
    db.execute("CREATE INDEX IF NOT EXISTS idx_spaces_owner_uid ON spaces(owner_user_id) WHERE owner_user_id > 0")
    db.execute("CREATE INDEX IF NOT EXISTS idx_comments_user ON brew_comments(user_id) WHERE user_id > 0")


def normalize_email(raw: str) -> str:
    em = str(raw or "").strip().lower()
    if not em or len(em) > 254 or not EMAIL_RE.fullmatch(em):
        raise ValueError("请输入有效的邮箱地址")
    return em


def _hash_code(email: str, code: str, secret: str) -> str:
    msg = f"email-code:{email}:{code}".encode("utf-8")
    return hmac.new(secret.encode("utf-8"), msg, hashlib.sha256).hexdigest()


def _sign_session(user_id: int, exp_s: int, secret: str) -> str:
    msg = f"user-sess:{int(user_id)}:{int(exp_s)}".encode("utf-8")
    sig = hmac.new(secret.encode("utf-8"), msg, hashlib.sha256).hexdigest()[:32]
    return f"{int(user_id)}:{int(exp_s)}:{sig}"


def make_user_cookie(user_id: int, secret: str) -> str:
    exp_s = int(time.time()) + SESSION_MAX_AGE_S
    tok = _sign_session(user_id, exp_s, secret)
    return f"{USER_COOKIE_NAME}={tok}; Path=/; Max-Age={SESSION_MAX_AGE_S}; HttpOnly; SameSite=Lax"


def make_clear_user_cookie() -> str:
    return f"{USER_COOKIE_NAME}=; Path=/; Max-Age=0; HttpOnly; SameSite=Lax"


def parse_user_id(cookie_header: str, secret: str) -> int:
    if not cookie_header or not secret:
        return 0
    try:
        c = SimpleCookie()
        c.load(cookie_header)
        raw = c[USER_COOKIE_NAME].value if USER_COOKIE_NAME in c else ""
        parts = raw.split(":")
        if len(parts) != 3:
            return 0
        uid = int(parts[0])
        exp_s = int(parts[1])
        if uid <= 0 or exp_s < int(time.time()):
            return 0
        expected = _sign_session(uid, exp_s, secret)
        if hmac.compare_digest(raw, expected):
            return uid
    except (CookieError, ValueError):
        pass
    return 0


def get_user(db, user_id: int) -> dict | None:
    if not user_id or int(user_id) <= 0:
        return None
    row = db.execute("SELECT id, email, nickname, created_ms FROM users WHERE id=?", (int(user_id),)).fetchone()
    if not row:
        return None
    em = row["email"]
    local, _, dom = em.partition("@")
    masked = (local[:2] + "***@" + dom) if len(local) > 2 else (local[:1] + "***@" + dom)
    return {"id": int(row["id"]), "email_masked": masked, "nickname": row["nickname"] or "", "created_ms": int(row["created_ms"])}


def send_smtp_code(email: str, code: str) -> None:
    host = (os.environ.get("BOOKOO_SMTP_HOST") or "").strip()
    if not host:
        raise RuntimeError("邮件发送通道尚未配置")
    port = int(os.environ.get("BOOKOO_SMTP_PORT") or "465")
    user = (os.environ.get("BOOKOO_SMTP_USER") or "").strip()
    pwd = (os.environ.get("BOOKOO_SMTP_PASS") or "").strip()
    sender = (os.environ.get("BOOKOO_SMTP_FROM") or user).strip()
    msg = EmailMessage()
    msg["Subject"] = f"分杯验证码：{code}"
    msg["From"] = sender
    msg["To"] = email
    msg.set_content(f"你的分杯验证码是 {code}，10 分钟内有效。若非本人操作请忽略。")
    with smtplib.SMTP_SSL(host, port, timeout=15) as smtp:
        if user and pwd:
            smtp.login(user, pwd)
        smtp.send_message(msg)


def request_email_code(db, email_raw: str, *, client_id: str, ip_raw: str, secret: str, sender=None) -> dict:
    email = normalize_email(email_raw)
    now = time.time_ns() // 1_000_000
    hour_ago = now - 3_600_000
    ip_hash = hashlib.sha256((ip_raw or "local").encode("utf-8")).hexdigest()[:24]

    em_cnt = db.execute(
        "SELECT count(*) FROM email_codes WHERE email=? AND created_ms>=?",
        (email, hour_ago),
    ).fetchone()[0]
    if em_cnt >= MAX_REQUESTS_PER_EMAIL_HOUR:
        raise PermissionError("验证码发送过于频繁，请稍后再试")

    ip_cnt = db.execute(
        "SELECT count(*) FROM email_codes WHERE ip_hash=? AND created_ms>=?",
        (ip_hash, hour_ago),
    ).fetchone()[0]
    if ip_cnt >= MAX_REQUESTS_PER_IP_HOUR:
        raise PermissionError("当前网络请求过多，请稍后再试")

    code = f"{secrets.randbelow(1_000_000):06d}"
    code_hash = _hash_code(email, code, secret)
    # Dispatch email BEFORE persisting so delivery failures never invalidate a prior valid OTP
    send_fn = sender or send_smtp_code
    send_fn(email, code)
    with db:
        db.execute(
            """INSERT INTO email_codes(email, code_hash, client_id, ip_hash, attempts, expires_ms, used_ms, created_ms)
               VALUES (?, ?, ?, ?, 0, ?, 0, ?)""",
            (email, code_hash, (client_id or "")[:64], ip_hash, now + CODE_TTL_MS, now),
        )
        db.execute("DELETE FROM email_codes WHERE created_ms < ?", (now - 86_400_000,))

    logging.info("Email verification code dispatched for %s", email.split("@")[-1])
    return {"ok": True, "expires_in_s": CODE_TTL_MS // 1000}


def verify_email_code(db, email_raw: str, code_raw: str, *, client_id: str, secret: str) -> tuple[dict, str]:
    email = normalize_email(email_raw)
    code = str(code_raw or "").strip()
    if not CODE_RE.fullmatch(code):
        raise ValueError("请输入 6 位数字验证码")
    now = time.time_ns() // 1_000_000

    row = db.execute(
        "SELECT * FROM email_codes WHERE email=? AND used_ms=0 ORDER BY id DESC LIMIT 1",
        (email,),
    ).fetchone()
    if not row or int(row["expires_ms"]) < now:
        raise ValueError("验证码已过期，请重新获取")
    if int(row["attempts"]) >= MAX_CODE_ATTEMPTS:
        raise ValueError("验证错误次数过多，请重新获取验证码")

    expected_hash = _hash_code(email, code, secret)
    if not hmac.compare_digest(row["code_hash"], expected_hash):
        with db:
            db.execute("UPDATE email_codes SET attempts=attempts+1 WHERE id=?", (int(row["id"]),))
        raise ValueError("验证码不正确")

    cid = (client_id or "").strip()[:64]
    with db:
        db.execute("UPDATE email_codes SET used_ms=? WHERE id=?", (now, int(row["id"])))
        u_row = db.execute("SELECT * FROM users WHERE email=?", (email,)).fetchone()
        guest_row = db.execute("SELECT nickname FROM guests WHERE client_id=?", (cid,)).fetchone() if cid else None
        local_nick = (guest_row["nickname"] if guest_row else "") or ""

        if u_row:
            uid = int(u_row["id"])
            merged_nick = u_row["nickname"] or local_nick
            if merged_nick != u_row["nickname"]:
                db.execute("UPDATE users SET nickname=?, updated_ms=? WHERE id=?", (merged_nick, now, uid))
        else:
            cur = db.execute(
                "INSERT INTO users(email, nickname, created_ms, updated_ms) VALUES (?, ?, ?, ?)",
                (email, local_nick, now, now),
            )
            uid = int(cur.lastrowid)
            merged_nick = local_nick

        # Link current device client_id -> user_id and migrate its comments & personal bars
        migrated_comments = 0
        migrated_spaces = 0
        if cid:
            if guest_row:
                db.execute(
                    "UPDATE guests SET user_id=?, nickname=CASE WHEN nickname='' THEN ? ELSE nickname END, updated_ms=? WHERE client_id=?",
                    (uid, merged_nick, now, cid),
                )
            else:
                db.execute(
                    "INSERT INTO guests(client_id, nickname, user_id, updated_ms) VALUES (?, ?, ?, ?)",
                    (cid, merged_nick, uid, now),
                )
            migrated_comments = db.execute(
                "UPDATE brew_comments SET user_id=? WHERE client_id=? AND user_id=0",
                (uid, cid),
            ).rowcount
            migrated_spaces = db.execute(
                "UPDATE spaces SET owner_user_id=? WHERE id > 0 AND owner_client_id=? AND owner_user_id=0",
                (uid, cid),
            ).rowcount

    cookie = make_user_cookie(uid, secret)
    user_pub = get_user(db, uid)
    return {
        "ok": True,
        "user": user_pub,
        "migrated_comments": int(migrated_comments or 0),
        "migrated_spaces": int(migrated_spaces or 0),
    }, cookie
