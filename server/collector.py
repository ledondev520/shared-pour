"""Small authenticated ingest service. Bind to loopback behind nginx HTTPS."""
import hashlib
import hmac
import json
import logging
import os
import re
import secrets
import sqlite3
import threading
import time
from contextlib import closing
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from http.cookies import SimpleCookie, CookieError
from pathlib import Path
from urllib.parse import parse_qs, urlsplit

from server.protocol import decode
from server import ai_review, bean_art, beans, comment_coach as comment_coach_mod, notebook, usage_ledger

MAX_BODY = 65536
MAX_BEAN_BODY = 1_600_000
ID = re.compile(r"[A-Za-z0-9_-]{1,64}\Z")
GUEST_ID = re.compile(r"[0-9a-f]{16,64}\Z")
MAC = re.compile(r"(?:[0-9a-f]{2}:){5}[0-9a-f]{2}\Z")


def integer(value, name, maximum=2**63 - 1):
    if type(value) is not int or not 0 <= value <= maximum:
        raise ValueError(f"invalid {name}")
    return value


def validate(payload, device_id):
    if not isinstance(payload, dict) or payload.get("device_id") != device_id:
        raise ValueError("wrong device")
    boot = payload.get("boot_id")
    mac = payload.get("scale_address")
    if not isinstance(boot, str) or not ID.fullmatch(boot):
        raise ValueError("invalid boot_id")
    if not isinstance(mac, str) or not MAC.fullmatch(mac):
        raise ValueError("invalid scale address")
    dropped = integer(payload.get("dropped"), "dropped")
    samples = payload.get("samples")
    if not isinstance(samples, list) or not 1 <= len(samples) <= 100:
        raise ValueError("expected 1..100 samples")
    rows = []
    previous = -1
    for s in samples:
        if not isinstance(s, dict):
            raise ValueError("invalid sample")
        seq = integer(s.get("seq"), "seq")
        if seq <= previous:
            raise ValueError("sequences must increase")
        previous = seq
        uptime = integer(s.get("uptime_ms"), "uptime_ms")
        unix = s.get("unix_ms")
        if unix is not None:
            integer(unix, "unix_ms", 4102444800000)
            if unix < 1704067200000:
                raise ValueError("invalid unix_ms")
        characteristic = s.get("characteristic")
        if characteristic not in ("ff11", "ff12"):
            raise ValueError("invalid characteristic")
        decoded = decode(s.get("raw"))
        canonical = {"scale_address": mac, "uptime_ms": uptime, "unix_ms": unix,
                     "characteristic": characteristic, "raw": s["raw"].lower()}
        fingerprint = hashlib.sha256(json.dumps(canonical, sort_keys=True).encode()).hexdigest()
        rows.append((device_id, boot, seq, mac, uptime, unix, characteristic,
                     canonical["raw"], fingerprint, *decoded.values()))
    return boot, dropped, rows


class Store:
    def __init__(self, path, on_brew_finished=None):
        self.path = path
        self.on_brew_finished = on_brew_finished
        with closing(self.connect()) as db:
            db.execute("PRAGMA journal_mode=WAL")
            db.executescript("""
                CREATE TABLE IF NOT EXISTS samples (
                    device_id TEXT NOT NULL, boot_id TEXT NOT NULL, seq INTEGER NOT NULL,
                    scale_address TEXT NOT NULL, uptime_ms INTEGER NOT NULL, unix_ms INTEGER,
                    characteristic TEXT NOT NULL, raw TEXT NOT NULL, fingerprint TEXT NOT NULL,
                    kind TEXT NOT NULL, timer_ms INTEGER, weight_cg INTEGER, flow_cgps INTEGER,
                    battery_pct INTEGER, event INTEGER, result_centi INTEGER, powder_cg INTEGER,
                    received_ms INTEGER NOT NULL,
                    PRIMARY KEY (device_id, boot_id, seq));
                CREATE TABLE IF NOT EXISTS device_status (
                    device_id TEXT PRIMARY KEY, boot_id TEXT NOT NULL,
                    dropped INTEGER NOT NULL, received_ms INTEGER NOT NULL,
                    last_seq INTEGER);
                CREATE VIEW IF NOT EXISTS readings AS SELECT *, weight_cg / 100.0 AS weight_g,
                    flow_cgps / 100.0 AS flow_gps, powder_cg / 100.0 AS powder_g FROM samples;
            """)
            cols = {r['name'] for r in db.execute("PRAGMA table_info(device_status)")}
            if 'last_seq' not in cols:
                db.execute("ALTER TABLE device_status ADD COLUMN last_seq INTEGER")
            notebook.initialize(db)

    def connect(self):
        db = sqlite3.connect(self.path, timeout=10)
        db.row_factory = sqlite3.Row
        db.execute("PRAGMA synchronous=NORMAL")
        return db

    def save(self, payload, device_id):
        boot, dropped, rows = validate(payload, device_id)
        now = time.time_ns() // 1000000
        db = self.connect()
        finished = []
        try:
            with db:
                db.execute("BEGIN IMMEDIATE")
                status_row = db.execute("SELECT boot_id, last_seq FROM device_status WHERE device_id=?", (device_id,)).fetchone()
                prev_boot = status_row['boot_id'] if status_row else None
                prev_last_seq = status_row['last_seq'] if (status_row and prev_boot == boot) else None

                state_row = db.execute("SELECT value FROM brew_state WHERE device_id=?", (device_id,)).fetchone()
                state = json.loads(state_row['value']) if state_row else {}
                same_boot = state.get('boot') == boot
                active = state.get('brew') if same_boot else None
                locked = bool(state.get('locked')) if same_boot else False
                frozen_idle = bool(state.get('frozen_idle')) if same_boot else False
                prev_timer = state.get('timer') if same_boot else None
                pending_baseline = state.get('baseline') if same_boot else None
                if same_boot:
                    dose_trk = dict(state.get('dose_trk') or {})
                else:
                    kept_pend = notebook.get_pending_dose(state, now)
                    dose_trk = {'pending': kept_pend} if kept_pend else {}
                dose_dirty = False

                first_inserted_rowid = None

                def insert_sample(full_row):
                    nonlocal first_inserted_rowid
                    existing = db.execute("SELECT fingerprint FROM samples WHERE device_id=? AND boot_id=? AND seq=?", full_row[:3]).fetchone()
                    if existing:
                        if existing[0] != full_row[8]:
                            raise ValueError("sequence reused with different data")
                        return 0
                    cur = db.execute("INSERT INTO samples VALUES (" + ",".join(["?"] * 18) + ")", full_row)
                    if first_inserted_rowid is None or cur.lastrowid < first_inserted_rowid:
                        first_inserted_rowid = cur.lastrowid
                    return 1

                inserted = 0
                skipped_idle = False
                for row in rows:
                    seq = row[2]
                    old = db.execute("SELECT fingerprint FROM samples WHERE device_id=? AND boot_id=? AND seq=?", row[:3]).fetchone()
                    if old:
                        if old[0] != row[8]:
                            raise ValueError("sequence reused with different data")
                        continue
                    if prev_last_seq is not None and seq <= prev_last_seq:
                        # Already accepted and filtered as idle in a prior upload of this boot.
                        continue

                    kind = row[9]
                    timer_ms = row[10]
                    if kind == 'weight':
                        notebook.update_live(db, device_id, timer_ms, row[11], row[12], row[13], now)
                        reset = prev_timer is not None and timer_ms < prev_timer
                        if reset:
                            if active:
                                # Persist the single reset frame so index_samples finishes the active brew.
                                inserted += insert_sample((*row, now))
                                active = None
                                locked = False
                                frozen_idle = False
                                pending_baseline = None
                                prev_timer = timer_ms
                                continue
                            frozen_idle = False
                        if not active and timer_ms == 0:
                            # Pre-brew idle (weighing beans / scale sitting at 0): hold only latest baseline + track dose.
                            notebook.track_prebrew_dose(
                                dose_trk, kind='weight', timer_ms=0, weight_cg=row[11],
                                flow_cgps=row[12], powder_cg=None, uptime_ms=row[4], now_ms=now,
                            )
                            dose_dirty = True
                            pending_baseline = [*row, now]
                            prev_timer = 0
                            skipped_idle = True
                            continue
                        if active and locked and prev_timer is not None and timer_ms >= prev_timer:
                            # Post-lift dead tail while timer keeps running unattended.
                            prev_timer = timer_ms
                            skipped_idle = True
                            continue
                        if frozen_idle and prev_timer is not None and timer_ms == prev_timer:
                            # Scale left sitting after timer stopped.
                            skipped_idle = True
                            continue
                        if prev_timer is not None and timer_ms != prev_timer:
                            frozen_idle = False

                    if pending_baseline is not None:
                        inserted += insert_sample(tuple(pending_baseline))
                        pending_baseline = None
                    inserted += insert_sample((*row, now))
                    if kind == 'weight':
                        if not active and prev_timer is not None and timer_ms > prev_timer:
                            active = -1  # Placeholder until index_samples runs at batch end.
                        prev_timer = timer_ms
                    elif kind == 'event' and row[14] == 1:
                        active = -1
                        prev_timer = timer_ms

                max_seq = max(prev_last_seq, rows[-1][2]) if prev_last_seq is not None else rows[-1][2]
                db.execute("""
                    INSERT INTO device_status(device_id, boot_id, dropped, received_ms, last_seq)
                    VALUES (?,?,?,?,?)
                    ON CONFLICT(device_id) DO UPDATE SET
                        boot_id=excluded.boot_id, dropped=excluded.dropped,
                        received_ms=excluded.received_ms, last_seq=excluded.last_seq
                """, (device_id, boot, dropped, now, max_seq))

                if inserted:
                    if first_inserted_rowid is not None:
                        db.execute(
                            "UPDATE notebook_cursor SET last_rowid = MIN(last_rowid, ?) WHERE id=1",
                            (first_inserted_rowid - 1,),
                        )
                    if dose_dirty:
                        pre = dict(state)
                        pre['dose_trk'] = dose_trk
                        db.execute('INSERT INTO brew_state VALUES (?,?) ON CONFLICT(device_id) DO UPDATE SET value=excluded.value',
                                   (device_id, json.dumps(pre)))
                        dose_dirty = False
                    finished = notebook.index_samples(db)

                if skipped_idle or dose_dirty or (pending_baseline is not None and not inserted) or (not inserted and not state):
                    fresh_row = db.execute("SELECT value FROM brew_state WHERE device_id=?", (device_id,)).fetchone()
                    fresh = json.loads(fresh_row['value']) if fresh_row else {}
                    if fresh.get('boot') != boot:
                        fresh = {'boot': boot}
                    if not inserted and dose_dirty:
                        fresh['dose_trk'] = dose_trk
                    if pending_baseline is not None:
                        fresh['baseline'] = pending_baseline
                        fresh['timer'] = 0
                        fresh['uptime'] = pending_baseline[4]
                        fresh['brew'] = None
                        fresh['locked'] = False
                        fresh['frozen_idle'] = False
                    else:
                        fresh.pop('baseline', None)
                        if skipped_idle:
                            fresh['timer'] = prev_timer
                            fresh['uptime'] = rows[-1][4]
                    db.execute('INSERT INTO brew_state VALUES (?,?) ON CONFLICT(device_id) DO UPDATE SET value=excluded.value',
                               (device_id, json.dumps(fresh)))
            result = {"boot_id": boot, "last_seq": rows[-1][2], "accepted": len(rows), "inserted": inserted}
        finally:
            db.close()
        if finished and self.on_brew_finished:
            for bid in finished:
                try:
                    self.on_brew_finished(bid)
                except Exception:
                    logging.exception("post-brew hook failed for brew %s", bid)
        return result


def guest_name_for_ip(forwarded: str, real_ip: str, peer_ip: str) -> str:
    raw = (forwarded.split(",")[0].strip() if forwarded else "") or (real_ip or "").strip() or (peer_ip or "")
    digits = re.sub(r"\D", "", raw)
    if digits:
        suffix = digits[-3:].zfill(3)
    else:
        suffix = f"{int(hashlib.sha256(raw.encode()).hexdigest()[:4], 16) % 1000:03d}"
    return f"咖友{suffix}"


def _html_safe_json(obj) -> str:
    raw = json.dumps(obj, ensure_ascii=False, separators=(",", ":"))
    return (
        raw.replace("&", "\\u0026")
           .replace("<", "\\u003c")
           .replace(">", "\\u003e")
           .replace("\u2028", "\\u2028")
           .replace("\u2029", "\\u2029")
    )


def _etag_matches(header_val: str | None, expected: str) -> bool:
    if not header_val:
        return False
    for tok in header_val.split(","):
        t = tok.strip()
        if t == "*" or t == expected or t == f"W/{expected}":
            return True
    return False


def _load_static_assets(web_dir: Path) -> tuple[dict[str, tuple[bytes, str, bool]], str, str]:
    css = (web_dir / 'style.css').read_bytes()
    js = (web_dir / 'app.js').read_bytes()
    beans_js_path = web_dir / 'beans.js'
    beans_js = beans_js_path.read_bytes() if beans_js_path.is_file() else b''
    viz_js_path = web_dir / 'coach_viz.js'
    viz_js = viz_js_path.read_bytes() if viz_js_path.is_file() else b''
    poster_js_path = web_dir / 'share_poster.js'
    poster_js = poster_js_path.read_bytes() if poster_js_path.is_file() else b''
    fav_path = web_dir / 'favicon.svg'
    fav = fav_path.read_bytes() if fav_path.is_file() else b''
    bundle_js = b"\n;\n".join(part for part in (js, viz_js, beans_js) if part)
    ver = hashlib.sha256(css + js + beans_js + viz_js + poster_js + fav).hexdigest()[:10]
    html = (web_dir / 'index.html').read_text(encoding='utf-8')
    html = html.replace('href="style.css"', f'href="style.css?v={ver}"')
    html = html.replace('src="bundle.js"', f'src="bundle.js?v={ver}"')
    html = html.replace('src="app.js"', f'src="app.js?v={ver}"')
    html = html.replace('src="beans.js"', f'src="beans.js?v={ver}"')
    html = html.replace('src="coach_viz.js"', f'src="coach_viz.js?v={ver}"')
    html = html.replace('src="share_poster.js"', f'src="share_poster.js?v={ver}"')
    html = html.replace('data-poster-src="share_poster.js"', f'data-poster-src="share_poster.js?v={ver}"')
    html = html.replace('href="favicon.svg"', f'href="favicon.svg?v={ver}"')
    assets = {
        '/': (html.encode('utf-8'), 'text/html; charset=utf-8', False),
        '/bundle.js': (bundle_js, 'text/javascript; charset=utf-8', True),
        '/app.js': (js, 'text/javascript; charset=utf-8', True),
        '/style.css': (css, 'text/css; charset=utf-8', True),
    }
    if beans_js:
        assets['/beans.js'] = (beans_js, 'text/javascript; charset=utf-8', True)
    if viz_js:
        assets['/coach_viz.js'] = (viz_js, 'text/javascript; charset=utf-8', True)
    if poster_js:
        assets['/share_poster.js'] = (poster_js, 'text/javascript; charset=utf-8', True)
    if fav:
        assets['/favicon.svg'] = (fav, 'image/svg+xml', True)
    return assets, ver, html


def make_server(address, path, token, device_id, notebook_token=None, public_notebook=False,
                reviewer=None, bean_analyzer=None, bean_illustrator=None, comment_coach=None):
    if len(token) < 32 or not ID.fullmatch(device_id):
        raise ValueError("strong token and valid device ID required")
    store = Store(path)
    usage_ledger.backfill_legacy_reviews(store)
    sol_model = os.environ.get("BOOKOO_SOL_MODEL", ai_review.DEFAULT_SOL_MODEL)
    if notebook_token is not None and len(notebook_token) < 32:
        raise ValueError("strong notebook token required")
    static_assets, asset_ver, html_template = _load_static_assets(Path(__file__).parent / 'web')
    advisor_mu = threading.Lock()
    advisor_state = {'running': False, 'dirty': False}

    def schedule_advisor() -> bool:
        if not (reviewer and reviewer.enabled and (reviewer.api_key or getattr(reviewer, 'schema_caller', None))):
            return False
        with closing(store.connect()) as db:
            if not db.execute("SELECT 1 FROM beans LIMIT 1").fetchone():
                return False
        with advisor_mu:
            if advisor_state['running']:
                advisor_state['dirty'] = True
                return True
            advisor_state['running'] = True
            advisor_state['dirty'] = False

        def _worker():
            while True:
                try:
                    ai_review.generate_bean_advisor(
                        store, reviewer.api_key, model=sol_model,
                        caller=getattr(reviewer, 'schema_caller', None),
                    )
                except Exception:
                    logging.exception("auto bean advisor refresh failed")
                with advisor_mu:
                    if advisor_state['dirty']:
                        advisor_state['dirty'] = False
                        continue
                    advisor_state['running'] = False
                    return

        threading.Thread(target=_worker, daemon=True, name="bean-advisor-auto").start()
        return True

    share_mu = threading.Lock()
    share_running: set[int] = set()
    share_dirty: set[int] = set()

    def schedule_share_card(brew_id: int) -> bool:
        if not (reviewer and reviewer.enabled and (reviewer.api_key or getattr(reviewer, 'schema_caller', None))):
            return False
        with closing(store.connect()) as db:
            cnt = db.execute("SELECT COUNT(*) FROM brew_comments WHERE brew_id=?", (brew_id,)).fetchone()[0]
            if not cnt:
                db.execute("DELETE FROM kv_cache WHERE key=?", (f'share_card:{brew_id}',))
                db.commit()
                return False
        with share_mu:
            if brew_id in share_running:
                share_dirty.add(brew_id)
                return True
            share_running.add(brew_id)
            share_dirty.discard(brew_id)

        def _worker():
            while True:
                try:
                    ai_review.generate_share_card(
                        store, brew_id, reviewer.api_key, model=sol_model,
                        caller=getattr(reviewer, 'schema_caller', None),
                    )
                except ValueError:
                    with closing(store.connect()) as db:
                        db.execute("DELETE FROM kv_cache WHERE key=?", (f'share_card:{brew_id}',))
                        db.commit()
                except Exception:
                    logging.exception("auto share card refresh failed for brew %s", brew_id)
                with share_mu:
                    if brew_id in share_dirty:
                        share_dirty.discard(brew_id)
                        continue
                    share_running.discard(brew_id)
                    return

        threading.Thread(target=_worker, daemon=True, name=f"share-card-{brew_id}").start()
        return True

    def maybe_schedule_daily_advisor(db, adv: dict | None) -> None:
        if not db.execute("SELECT 1 FROM beans LIMIT 1").fetchone():
            return
        if not adv or not adv.get("pick_today"):
            schedule_advisor()
            return
        updated_ms = int(adv.get("updated_ms") or 0)
        if not updated_ms or ai_review._fmt_cn(updated_ms)[:10] < ai_review._today_cn():
            schedule_advisor()

    if reviewer is not None:
        reviewer.store = store
        if reviewer.enabled:
            def _on_brew_finished(bid):
                res = reviewer.schedule(bid, auto=True)
                if res != 'skipped':
                    schedule_advisor()
            store.on_brew_finished = _on_brew_finished
    if bean_analyzer is not None:
        bean_analyzer.store = store
        bean_analyzer.on_ready = schedule_advisor
    if bean_illustrator is not None:
        bean_illustrator.store = store
    if comment_coach is not None:
        comment_coach.store = store

    def _build_bootstrap(db, query: str, ai_on: bool, guest_profile: dict) -> dict:
        qs = parse_qs(query)
        raw_bid = (qs.get('brew') or [''])[0]
        req_bid = int(raw_bid) if raw_bid.isdigit() and int(raw_bid) > 0 else None
        cid = guest_profile.get('client_id') or ''
        result = notebook.bootstrap(db, brew_id=req_bid, client_id=cid)
        result['status']['ai_enabled'] = ai_on
        result['status']['guest_name'] = guest_profile['name']
        result['status']['guest'] = guest_profile
        if result['detail']:
            result['detail']['ai_enabled'] = ai_on
            sc = ai_review.read_kv(db, f"share_card:{result['detail']['id']}")
            result['detail']['share_card'] = sc
            if sc is None and result['detail'].get('comments'):
                schedule_share_card(int(result['detail']['id']))
        result['advisor'] = ai_review.read_kv(db, 'bean_advisor')
        maybe_schedule_daily_advisor(db, result['advisor'])
        return result

    class Handler(BaseHTTPRequestHandler):
        protocol_version = "HTTP/1.1"

        def setup(self):
            super().setup()
            self.connection.settimeout(15)

        def reply(self, status, value, cookie=None, mime="application/json", cache="no-store", etag=None):
            body = value if isinstance(value, bytes) else json.dumps(value, separators=(",", ":")).encode()
            self.send_response(status)
            if status >= 400:
                self.close_connection = True
                self.send_header("Connection", "close")
            self.send_header("Content-Type", mime)
            self.send_header("Content-Length", str(len(body)))
            self.send_header("Cache-Control", cache)
            if etag:
                self.send_header("ETag", etag)
            self.send_header("X-Content-Type-Options", "nosniff")
            self.send_header("Referrer-Policy", "no-referrer")
            self.send_header("Content-Security-Policy", "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data: blob:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'")
            if cookie:
                self.send_header("Set-Cookie", cookie)
            self.end_headers()
            if body:
                self.wfile.write(body)

        def ip_guest_name(self) -> str:
            return guest_name_for_ip(
                self.headers.get('X-Forwarded-For', ''),
                self.headers.get('X-Real-IP', ''),
                self.client_address[0],
            )

        def resolve_guest_id(self) -> tuple[str, str | None]:
            cookie_cid = ''
            raw_cookie = self.headers.get('Cookie', '')
            if raw_cookie:
                try:
                    c = SimpleCookie()
                    c.load(raw_cookie)
                    if 'bookoo_guest_id' in c and GUEST_ID.fullmatch(c['bookoo_guest_id'].value):
                        cookie_cid = c['bookoo_guest_id'].value
                except CookieError:
                    pass
            hdr_cid = (self.headers.get('X-Guest-Id') or '').strip().lower()
            if hdr_cid and not GUEST_ID.fullmatch(hdr_cid):
                hdr_cid = ''
            cid = cookie_cid or hdr_cid or secrets.token_hex(16)
            set_cookie = None if cookie_cid == cid else f'bookoo_guest_id={cid}; Path=/; Max-Age=31536000; SameSite=Lax'
            return cid, set_cookie

        def do_GET(self):
            parts = urlsplit(self.path)
            route = parts.path
            if route == '/' and self.notebook_authorized():
                cid, g_cookie = self.resolve_guest_id()
                ip_name = self.ip_guest_name()
                ai_on = bool(reviewer and reviewer.enabled)
                try:
                    with closing(store.connect()) as db:
                        g_prof = notebook.get_guest_profile(db, cid, ip_name)
                        boot = _build_bootstrap(db, parts.query, ai_on, g_prof)
                    boot_tag = f'<script id="boot-data" type="application/json">{_html_safe_json(boot)}</script>'
                    page = html_template.replace('<div id="app" hidden>', '<div id="app">', 1)
                    page = page.replace('</body>', boot_tag + '\n</body>', 1)
                    self.reply(200, page.encode('utf-8'), cookie=g_cookie, mime='text/html; charset=utf-8', cache='no-store')
                    return
                except sqlite3.Error:
                    logging.exception('inline bootstrap failed; serving static shell')
            if route in static_assets:
                data, mime, immutable = static_assets[route]
                etag = f'"{asset_ver}"'
                if _etag_matches(self.headers.get('If-None-Match'), etag):
                    self.reply(304, b'', mime=mime, cache='no-cache', etag=etag)
                    return
                cache = 'public, max-age=31536000, immutable' if (immutable and f'v={asset_ver}' in parts.query) else 'no-cache'
                self.reply(200, data, mime=mime, cache=cache, etag=etag)
            elif route == '/healthz':
                self.reply(200, {'status':'ok'})
            elif route == '/api/usage':
                auth = self.headers.get('Authorization', '').encode()
                valid_tokens = [t for t in (token, notebook_token) if t]
                if not any(hmac.compare_digest(auth, ('Bearer ' + t).encode()) for t in valid_tokens):
                    self.reply(401, {'error': '需要管理员鉴权'})
                    return
                with closing(store.connect()) as db:
                    self.reply(200, usage_ledger.usage_summary(db))
                return
            elif route.startswith('/api/'):
                if not self.notebook_authorized():
                    self.reply(401, {'error':'请使用私人入口登录'})
                    return
                try:
                    cid, g_cookie = self.resolve_guest_id()
                    ip_name = self.ip_guest_name()
                    ai_on = bool(reviewer and reviewer.enabled)
                    with closing(store.connect()) as db:
                        if route == '/api/status':
                            g_prof = notebook.get_guest_profile(db, cid, ip_name)
                            result = notebook.overview(db)
                            result['ai_enabled'] = ai_on
                            result['guest_name'] = g_prof['name']
                            result['guest'] = g_prof
                        elif route == '/api/bootstrap':
                            g_prof = notebook.get_guest_profile(db, cid, ip_name)
                            result = _build_bootstrap(db, parts.query, ai_on, g_prof)
                        elif route == '/api/brews':
                            result = notebook.list_brews(db)
                        elif re.fullmatch(r'/api/brews/[1-9][0-9]*',route):
                            compact = 'compact=1' in parts.query
                            bid = int(route.rsplit('/',1)[1])
                            result = notebook.brew_detail(db, bid, compact=compact, client_id=cid)
                            result['ai_enabled'] = ai_on
                            sc = ai_review.read_kv(db, f'share_card:{bid}')
                            result['share_card'] = sc
                            if sc is None and result.get('comments'):
                                schedule_share_card(bid)
                        elif route == '/api/beans':
                            result = beans.list_beans(db)
                        elif route == '/api/beans/advisor':
                            adv = ai_review.read_kv(db, 'bean_advisor')
                            maybe_schedule_daily_advisor(db, adv)
                            result = adv or {}
                        elif re.fullmatch(r'/api/beans/[1-9][0-9]*', route):
                            result = beans.get_bean(db, int(route.rsplit('/', 1)[1]))
                        elif re.fullmatch(r'/api/beans/[1-9][0-9]*/image', route):
                            img_bytes, img_mime = beans.read_image(db, store.path, int(route.split('/')[3]))
                            m_cache = 'public, max-age=31536000, immutable' if 'v=' in parts.query else 'public, max-age=86400'
                            self.reply(200, img_bytes, mime=img_mime, cache=m_cache)
                            return
                        elif re.fullmatch(r'/api/beans/[1-9][0-9]*/art', route):
                            art_bytes, art_mime = bean_art.read_art(db, store.path, int(route.split('/')[3]))
                            m_cache = 'public, max-age=31536000, immutable' if 'v=' in parts.query else 'public, max-age=86400'
                            self.reply(200, art_bytes, mime=art_mime, cache=m_cache)
                            return
                        elif re.fullmatch(r'/api/comments/[1-9][0-9]*/(image|guide)', route):
                            parts_p = route.split('/')
                            m_bytes, m_mime = comment_coach_mod.read_comment_media(db, store.path, int(parts_p[3]), parts_p[4])
                            m_cache = 'public, max-age=31536000, immutable' if 'v=' in parts.query else 'public, max-age=86400'
                            self.reply(200, m_bytes, mime=m_mime, cache=m_cache)
                            return
                        else:
                            raise LookupError()
                    self.reply(200, result, cookie=(g_cookie if route in ('/api/status', '/api/bootstrap') else None))
                except LookupError:
                    self.reply(404,{'error':'记录不存在'})
                except sqlite3.Error:
                    logging.exception('notebook read failure')
                    self.reply(503,{'error':'暂时无法读取，请稍后重试'})
            else:
                self.reply(404, {'error':'not found'})

        def notebook_authorized(self):
            if public_notebook:
                return True
            try:
                cookies = SimpleCookie(self.headers.get('Cookie',''))
                value = cookies['bookoo_notebook'].value if 'bookoo_notebook' in cookies else ''
                return bool(notebook_token) and hmac.compare_digest(value.encode(),notebook_token.encode())
            except CookieError:
                return False

        def notebook_post(self):
            if self.headers.get('X-Notebook') != '1':
                self.reply(403,{'error':'请求来源不符'})
                return
            parts = urlsplit(self.path)
            route = parts.path
            compact = 'compact=1' in parts.query
            if route != '/api/login' and not self.notebook_authorized():
                self.reply(401,{'error':'请重新登录'})
                return
            try:
                size = int(self.headers.get('Content-Length','0'))
                allows_img = (
                    route == '/api/beans'
                    or bool(re.fullmatch(r'/api/beans/[1-9][0-9]*', route))
                    or bool(re.fullmatch(r'/api/brews/[1-9][0-9]*/comments', route))
                )
                max_len = MAX_BEAN_BODY if allows_img else 10000
                if not 0 < size <= max_len or self.headers.get('Transfer-Encoding') or self.headers.get('Content-Type','').split(';')[0] != 'application/json':
                    raise ValueError()
                body = json.loads(self.rfile.read(size))
                if route == '/api/login':
                    supplied = body.get('key') if isinstance(body,dict) else None
                    if not isinstance(supplied,str) or not notebook_token or not hmac.compare_digest(supplied.encode(),notebook_token.encode()):
                        self.reply(401,{'error':'访问码不正确'})
                        return
                    self.reply(200,{'ok':True},cookie=f'bookoo_notebook={notebook_token}; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=2592000')
                elif route == '/api/guest':
                    if not isinstance(body, dict):
                        raise ValueError()
                    cid, g_cookie = self.resolve_guest_id()
                    ip_name = self.ip_guest_name()
                    with closing(store.connect()) as db:
                        prof = notebook.save_guest_profile(
                            db, cid, body.get('nickname', ''), ip_name,
                            claim_ids=body.get('claim_comment_ids'),
                            claim_ip_legacy=bool(body.get('claim_ip_legacy')),
                            claim_legacy_authors=body.get('claim_legacy_authors'),
                        )
                    for bid in (prof.pop('affected_brews', None) or [])[:3]:
                        schedule_share_card(int(bid))
                    self.reply(200, prof, cookie=g_cookie)
                elif re.fullmatch(r'/api/brews/[1-9][0-9]*',route):
                    brew_id = int(route.rsplit('/',1)[1])
                    cid, _ = self.resolve_guest_id()
                    with closing(store.connect()) as db:
                        notebook.annotate(db, brew_id, body)
                        result = notebook.brew_detail(db, brew_id, compact=compact, client_id=cid)
                        result['ai_enabled'] = bool(reviewer and reviewer.enabled)
                        result['share_card'] = ai_review.read_kv(db, f'share_card:{brew_id}')
                    if isinstance(body, dict) and ('dose_g' in body or 'bean_id' in body):
                        schedule_advisor()
                    self.reply(200, result)
                elif re.fullmatch(r'/api/brews/[1-9][0-9]*/comments',route):
                    brew_id = int(route.split('/')[3])
                    cid, g_cookie = self.resolve_guest_id()
                    ip_name = self.ip_guest_name()
                    with closing(store.connect()) as db:
                        prof = notebook.get_guest_profile(db, cid, ip_name)
                        if isinstance(body, dict):
                            body = dict(body)
                            if prof['custom']:
                                body['author'] = prof['name']
                            elif not str(body.get('author') or '').strip():
                                body['author'] = prof['name']
                        created = notebook.add_comment(db, brew_id, body, db_path=store.path, client_id=cid)
                    if comment_coach and comment_coach.enabled:
                        try:
                            comment_coach.schedule(brew_id, created['id'])
                        except (PermissionError, RuntimeError, LookupError):
                            pass
                    with closing(store.connect()) as db:
                        result = notebook.brew_detail(db, brew_id, compact=compact, client_id=cid)
                        result['ai_enabled'] = bool(reviewer and reviewer.enabled)
                        result['share_card'] = ai_review.read_kv(db, f'share_card:{brew_id}')
                    schedule_share_card(brew_id)
                    self.reply(200, result, cookie=g_cookie)
                elif re.fullmatch(r'/api/brews/[1-9][0-9]*/comments/[1-9][0-9]*/delete', route):
                    parts_r = route.split('/')
                    brew_id, comment_id = int(parts_r[3]), int(parts_r[5])
                    cid, _ = self.resolve_guest_id()
                    with closing(store.connect()) as db:
                        notebook.delete_comment(db, brew_id, comment_id, db_path=store.path)
                        result = notebook.brew_detail(db, brew_id, compact=compact, client_id=cid)
                        result['ai_enabled'] = bool(reviewer and reviewer.enabled)
                        result['share_card'] = ai_review.read_kv(db, f'share_card:{brew_id}')
                    schedule_share_card(brew_id)
                    self.reply(200, result)
                elif re.fullmatch(r'/api/brews/[1-9][0-9]*/review',route):
                    brew_id = int(route.split('/')[3])
                    cid, _ = self.resolve_guest_id()
                    if not reviewer or not reviewer.enabled:
                        self.reply(503,{'error':'AI 点评尚未启用'})
                        return
                    reviewer.schedule(brew_id, auto=False)
                    with closing(store.connect()) as db:
                        result = notebook.brew_detail(db, brew_id, compact=True, client_id=cid)
                        result['ai_enabled'] = True
                        result['share_card'] = ai_review.read_kv(db, f'share_card:{brew_id}')
                    self.reply(200, result)
                elif re.fullmatch(r'/api/brews/[1-9][0-9]*/share-card', route):
                    brew_id = int(route.split('/')[3])
                    if not reviewer or not reviewer.enabled:
                        self.reply(503, {'error': 'AI 风味卡尚未启用'})
                        return
                    card = ai_review.generate_share_card(store, brew_id, reviewer.api_key, model=sol_model, caller=getattr(reviewer, 'schema_caller', None))
                    self.reply(200, card)
                elif route == '/api/beans/advisor':
                    if not reviewer or not reviewer.enabled:
                        self.reply(503, {'error': 'AI 管家尚未启用'})
                        return
                    with advisor_mu:
                        if advisor_state['running']:
                            self.reply(429, {'error': '管家正在思考中，请稍候几秒'})
                            return
                        advisor_state['running'] = True
                    try:
                        res = ai_review.generate_bean_advisor(store, reviewer.api_key, model=sol_model, caller=getattr(reviewer, 'schema_caller', None))
                    finally:
                        with advisor_mu:
                            advisor_state['running'] = False
                    self.reply(200, res)
                elif route == '/api/beans':
                    with closing(store.connect()) as db:
                        bean, has_img = beans.create_bean(db, store.path, body)
                    scheduled_ocr = False
                    if (has_img or body.get('analyze', True)) and bean_analyzer and bean_analyzer.enabled:
                        try:
                            bean_analyzer.schedule(bean['id'])
                            scheduled_ocr = True
                        except PermissionError:
                            pass
                    if not scheduled_ocr:
                        schedule_advisor()
                    with closing(store.connect()) as db:
                        result = beans.get_bean(db, bean['id'])
                    self.reply(200, result)
                elif re.fullmatch(r'/api/beans/[1-9][0-9]*', route):
                    bean_id = int(route.rsplit('/', 1)[1])
                    with closing(store.connect()) as db:
                        bean, new_img = beans.update_bean(db, store.path, bean_id, body)
                    scheduled_ocr = False
                    if new_img and bean_analyzer and bean_analyzer.enabled:
                        try:
                            bean_analyzer.schedule(bean_id)
                            scheduled_ocr = True
                        except PermissionError:
                            pass
                    if not scheduled_ocr and isinstance(body, dict) and (set(body) & {'weight_g', 'roast_date', 'name', 'roast_level', 'notes', 'active'}):
                        schedule_advisor()
                    with closing(store.connect()) as db:
                        result = beans.get_bean(db, bean_id)
                    self.reply(200, result)
                elif re.fullmatch(r'/api/beans/[1-9][0-9]*/activate', route):
                    bean_id = int(route.split('/')[3])
                    with closing(store.connect()) as db:
                        result = beans.activate_bean(db, bean_id)
                    schedule_advisor()
                    self.reply(200, result)
                elif re.fullmatch(r'/api/beans/[1-9][0-9]*/analyze', route):
                    bean_id = int(route.split('/')[3])
                    if not bean_analyzer or not bean_analyzer.enabled:
                        self.reply(503, {'error': 'AI 识卡尚未启用'})
                        return
                    bean_analyzer.schedule(bean_id)
                    with closing(store.connect()) as db:
                        result = beans.get_bean(db, bean_id)
                    self.reply(200, result)
                elif re.fullmatch(r'/api/beans/[1-9][0-9]*/illustrate', route):
                    bean_id = int(route.split('/')[3])
                    if not bean_illustrator or not bean_illustrator.enabled:
                        self.reply(503, {'error': 'AI 手绘插画尚未启用'})
                        return
                    bean_illustrator.schedule(bean_id)
                    with closing(store.connect()) as db:
                        result = beans.get_bean(db, bean_id)
                    self.reply(200, result)
                else:
                    self.reply(404,{'error':'not found'})
            except PermissionError as e:
                self.reply(429,{'error':str(e)})
            except RuntimeError as e:
                self.reply(503,{'error':str(e)})
            except (ValueError,UnicodeError,RecursionError) as e:
                msg = str(e) if (isinstance(e, ValueError) and str(e) and any('\u4e00' <= ch <= '\u9fff' for ch in str(e))) else '内容格式不正确或超出长度限制'
                self.reply(400,{'error':msg})
            except LookupError:
                self.reply(404,{'error':'记录不存在'})
            except sqlite3.Error:
                logging.exception('notebook write failure')
                self.reply(503,{'error':'保存失败，请重试；你填写的内容仍保留在页面'})

        def do_POST(self):
            if urlsplit(self.path).path.startswith('/api/'):
                self.notebook_post()
                return
            if self.path != "/v1/samples":
                self.reply(404, {"error": "not found"})
                return
            auth = self.headers.get("Authorization", "").encode()
            if not hmac.compare_digest(auth, ("Bearer " + token).encode()):
                self.reply(401, {"error": "unauthorized"})
                return
            if self.headers.get("Content-Type", "").split(";")[0] != "application/json":
                self.reply(415, {"error": "JSON required"})
                return
            try:
                size = int(self.headers.get("Content-Length", "0"))
                if not 0 < size <= MAX_BODY or self.headers.get("Transfer-Encoding"):
                    self.reply(413, {"error": "body size"})
                    return
                body = self.rfile.read(size)
                if len(body) != size:
                    raise ValueError("incomplete body")
                payload = json.loads(body)
                result = store.save(payload, device_id)
            except (ValueError, UnicodeError, RecursionError):
                self.reply(400, {"error": "invalid payload or conflicting sequence"})
                return
            except sqlite3.Error:
                logging.exception("storage failure")
                self.reply(503, {"error": "storage unavailable; retry"})
                return
            self.reply(200, result)

        def log_message(self, fmt, *args):
            logging.info("%s %s", self.address_string(), fmt % args)

    return ThreadingHTTPServer(address, Handler)


if __name__ == "__main__":
    logging.basicConfig(level=logging.INFO)
    db_path = Path(os.environ.get("BOOKOO_DB", "/var/lib/bookoo-collector/readings.sqlite3"))
    db_path.parent.mkdir(parents=True, exist_ok=True)
    # Owner request: notebook is public (no login required); ingest still requires Bearer device token.
    sol_model = os.environ.get("BOOKOO_SOL_MODEL", ai_review.DEFAULT_SOL_MODEL)
    decision_model = os.environ.get("BOOKOO_DECISION_MODEL", comment_coach_mod.DEFAULT_DECISION_MODEL)
    image_model = os.environ.get("BOOKOO_IMAGE_MODEL", bean_art.DEFAULT_IMAGE_MODEL)
    gemini_key = (os.environ.get("GEMINI_API_KEY") or os.environ.get("GOOGLE_API_KEY") or "").strip()
    comment_model = os.environ.get(
        "BOOKOO_COMMENT_MODEL",
        ai_review.DEFAULT_GEMINI_MODEL if gemini_key else sol_model,
    )
    reviewer = ai_review.from_env(None)
    bean_analyzer = beans.BeanAnalyzer(
        None,
        api_key=os.environ.get("OPENAI_API_KEY", ""),
        model=sol_model,
        effort="medium",
    )
    bean_illustrator = bean_art.BeanIllustrator(
        None,
        api_key=os.environ.get("OPENAI_API_KEY", ""),
        text_model=sol_model,
        image_model=image_model,
    )
    comment_coach = comment_coach_mod.CommentCoach(
        None,
        api_key=os.environ.get("OPENAI_API_KEY", ""),
        gemini_api_key=gemini_key,
        model=comment_model,
        decision_model=decision_model,
        image_model=image_model,
    )
    make_server(("127.0.0.1", int(os.environ.get("BOOKOO_PORT", "8920"))), str(db_path),
                os.environ["BOOKOO_TOKEN"], os.environ.get("BOOKOO_DEVICE_ID", "bookoo-s3-01"),
                os.environ.get('BOOKOO_NOTEBOOK_TOKEN'), public_notebook=True,
                reviewer=reviewer, bean_analyzer=bean_analyzer,
                bean_illustrator=bean_illustrator, comment_coach=comment_coach).serve_forever()
