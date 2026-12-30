"""Small authenticated ingest service. Bind to loopback behind nginx HTTPS."""
import hashlib
import hmac
import json
import logging
import os
import re
import secrets
import sqlite3
import time
from contextlib import closing
from http import HTTPStatus
from http.cookies import CookieError, SimpleCookie
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qs, urlsplit

from server import (
    ai_review,
    bean_art,
    beans,
    cache_media,
    comment_coach as comment_coach_mod,
    email_auth,
    latte_art,
    manual_brew,
    notebook,
    sensory,
    shared_beans,
    spaces,
    usage_ledger,
)
from server.store import ID, MAC, Store, integer, validate

MAX_BODY = 65536
MAX_BEAN_BODY = 1_600_000
GUEST_ID = re.compile(r"[0-9a-f]{16,64}\Z")

RE_BREW_ID = re.compile(r"/api/brews/([1-9][0-9]*)\Z")
RE_BREW_COMMENTS = re.compile(r"/api/brews/([1-9][0-9]*)/comments\Z")
RE_BREW_COMMENT_DEL = re.compile(r"/api/brews/([1-9][0-9]*)/comments/([1-9][0-9]*)/delete\Z")
RE_BREW_COMMENT_RETRY = re.compile(r"/api/brews/([1-9][0-9]*)/comments/([1-9][0-9]*)/retry\Z")
RE_BREW_REVIEW = re.compile(r"/api/brews/([1-9][0-9]*)/review\Z")
RE_BREW_SHARE = re.compile(r"/api/brews/([1-9][0-9]*)/share-card\Z")
RE_BEAN_ID = re.compile(r"/api/beans/([1-9][0-9]*)\Z")
RE_BEAN_IMAGE = re.compile(r"/api/beans/([1-9][0-9]*)/image\Z")
RE_BEAN_ART = re.compile(r"/api/beans/([1-9][0-9]*)/art\Z")
RE_BEAN_ACTIVATE = re.compile(r"/api/beans/([1-9][0-9]*)/activate\Z")
RE_BEAN_ANALYZE = re.compile(r"/api/beans/([1-9][0-9]*)/analyze\Z")
RE_BEAN_ILLUSTRATE = re.compile(r"/api/beans/([1-9][0-9]*)/illustrate\Z")
RE_BEAN_SHARED = re.compile(r"/api/beans/([1-9][0-9]*)/shared\Z")
RE_BEAN_SHARE_CODE = re.compile(r"/api/beans/([1-9][0-9]*)/share\Z")
RE_SHARED_BEAN = re.compile(r"/api/shared-bean/([a-z0-9]{6,16})\Z")
RE_SHARED_BEAN_MEDIA = re.compile(r"/api/shared-bean/([a-z0-9]{6,16})/(art|image)\Z")
RE_COMMENT_MEDIA = re.compile(r"/api/comments/([1-9][0-9]*)/(image|guide)\Z")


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
    if not header_val or not expected:
        return False
    for tok in header_val.split(","):
        t = tok.strip()
        if t == "*" or t == expected or t == f"W/{expected}":
            return True
    return False


def _parse_int_param(qs: dict, name: str) -> int | None:
    raw = (qs.get(name) or [''])[0]
    return int(raw) if raw.isdigit() and int(raw) > 0 else None


def _parse_thumb_width(qs: dict) -> int | None:
    w = _parse_int_param(qs, 'w')
    return w if w in cache_media.ALLOWED_THUMB_WIDTHS else None


def make_server(address, path, token, device_id, notebook_token=None, public_notebook=False,
                reviewer=None, bean_analyzer=None, bean_illustrator=None, comment_coach=None,
                latte_coach=None, ota_dir=None, email_auth_enabled: bool = False, email_sender=None):
    if len(token) < 32 or not ID.fullmatch(device_id):
        raise ValueError("strong token and valid device ID required")
    store = Store(path)
    ota_root = Path(ota_dir) if ota_dir else Path(os.environ.get("BOOKOO_OTA_DIR") or (Path(path).parent / "ota"))
    ota_cache = {"key": None, "manifest": None, "bin_path": None}

    def _read_ota_release():
        mf_path = ota_root / "manifest.json"
        if not mf_path.is_file():
            return None, None
        try:
            mf = json.loads(mf_path.read_text("utf-8"))
            ver = str(mf.get("version") or "").strip()[:64]
            raw_fname = str(mf.get("file") or "firmware.bin")
            fname = Path(raw_fname).name
            if not ver or not fname or fname != raw_fname:
                return None, None
            bin_path = (ota_root / fname).resolve()
            if bin_path.parent != ota_root.resolve() or not bin_path.is_file():
                return None, None
            st_m = mf_path.stat()
            st_b = bin_path.stat()
            ck = (st_m.st_mtime_ns, st_b.st_mtime_ns, st_b.st_size)
            if ota_cache["key"] == ck:
                return ota_cache["manifest"], ota_cache["bin_path"]
            raw_sha = hashlib.sha256(bin_path.read_bytes()).hexdigest()
            declared_sha = str(mf.get("sha256") or "").strip().lower()
            if declared_sha and declared_sha != raw_sha:
                logging.warning("OTA manifest sha256 mismatch; refusing to serve")
                return None, None
            info = {"version": ver, "sha256": raw_sha, "size": int(st_b.st_size)}
            ota_cache.update(key=ck, manifest=info, bin_path=bin_path)
            return info, bin_path
        except Exception:
            logging.exception("Failed reading OTA manifest")
            return None, None
    usage_ledger.backfill_legacy_reviews(store)
    sol_model = os.environ.get("BOOKOO_SOL_MODEL", ai_review.DEFAULT_SOL_MODEL)
    if notebook_token is not None and len(notebook_token) < 32:
        raise ValueError("strong notebook token required")

    bundle = cache_media.load_static_bundle(Path(__file__).parent / 'web')
    static_assets = bundle['assets']
    asset_ver = bundle['ver']
    auth_prefix = bundle['auth_prefix']
    auth_suffix = bundle['auth_suffix']
    space_prefix, space_suffix = spaces.rewrite_space_html(auth_prefix, auth_suffix)
    space_secret = spaces.derive_secret(token)
    shell_raw = bundle['shell_raw']
    shell_gz = bundle['shell_gz']
    shell_etag = bundle['shell_etag']
    csp_header = (
        f"default-src 'self'; script-src 'self'; style-src 'self' {bundle['style_csp']}; "
        "img-src 'self' data: blob:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'"
    )

    advisor_jobs = cache_media.CoalescedJobs()
    share_jobs = cache_media.CoalescedJobs()

    advisor_retry_after: dict[int, float] = {}

    def _run_advisor(force=False, space_id: int = 0):
        return ai_review.generate_bean_advisor(
            store, reviewer.api_key, model=sol_model,
            caller=getattr(reviewer, 'schema_caller', None), force=force, space_id=space_id,
        )

    def _advisor_failed(_exc, space_id: int = 0):
        advisor_retry_after[int(space_id)] = time.monotonic() + 300
        logging.exception("auto bean advisor refresh failed")

    def schedule_advisor(*, mark_dirty=True, space_id: int = 0) -> bool:
        sid = int(space_id)
        if not (reviewer and reviewer.enabled and (reviewer.api_key or getattr(reviewer, 'schema_caller', None))):
            return False
        with closing(store.connect()) as db:
            if not db.execute("SELECT 1 FROM beans WHERE space_id=? LIMIT 1", (sid,)).fetchone():
                return False
        advisor_jobs.schedule(
            f"advisor:{sid}", lambda: _run_advisor(space_id=sid),
            on_error=lambda e: _advisor_failed(e, sid), mark_dirty=mark_dirty,
        )
        return True

    def _run_share_card(brew_id: int, space_id: int | None = None):
        return ai_review.generate_share_card(
            store, brew_id, reviewer.api_key, model=sol_model,
            caller=getattr(reviewer, 'schema_caller', None), space_id=space_id,
        )

    def _on_share_error(brew_id: int, exc: Exception):
        if isinstance(exc, ValueError):
            with closing(store.connect()) as db:
                db.execute("DELETE FROM kv_cache WHERE key=?", (f'share_card:{brew_id}',))
                db.commit()
            store.bump()
        elif not isinstance(exc, PermissionError):
            logging.exception("auto share card refresh failed for brew %s", brew_id)

    def schedule_share_card(brew_id: int) -> bool:
        if not (reviewer and reviewer.enabled and (reviewer.api_key or getattr(reviewer, 'schema_caller', None))):
            return False
        with closing(store.connect()) as db:
            cnt = db.execute("SELECT COUNT(*) FROM brew_comments WHERE brew_id=?", (brew_id,)).fetchone()[0]
            if not cnt:
                db.execute("DELETE FROM kv_cache WHERE key=?", (f'share_card:{brew_id}',))
                db.commit()
                store.bump()
                return False
        share_jobs.schedule(
            brew_id,
            lambda: _run_share_card(brew_id),
            on_error=lambda e: _on_share_error(brew_id, e),
        )
        return True

    def maybe_schedule_daily_advisor(has_beans: bool, adv: dict | None, space_id: int = 0) -> None:
        sid = int(space_id)
        if not has_beans or time.monotonic() < advisor_retry_after.get(sid, 0.0):
            return
        updated_ms = (adv or {}).get("updated_ms")
        if not updated_ms or usage_ledger._today_cn(updated_ms) != usage_ledger._today_cn():
            schedule_advisor(mark_dirty=False, space_id=sid)

    if reviewer is not None:
        reviewer.store = store
        if reviewer.enabled:
            def _on_brew_finished(bid):
                res = reviewer.schedule(bid, auto=True)
                if res != 'skipped':
                    schedule_advisor(space_id=0)
            store.on_brew_finished = _on_brew_finished
            reviewer.on_ready = lambda bid: schedule_share_card(bid)
    if bean_analyzer is not None:
        bean_analyzer.store = store
        bean_analyzer.on_ready = lambda sid=0: schedule_advisor(space_id=sid)
    if bean_illustrator is not None:
        bean_illustrator.store = store
    if comment_coach is not None:
        comment_coach.store = store
    if latte_coach is not None:
        latte_coach.store = store

    # --- Coherent RAM-cached projections ---
    def _attach_status_ctx(db, ov: dict, ai_on: bool, g_prof: dict, space: dict, is_owner: bool, my_space: dict | None) -> dict:
        st = dict(ov)
        st['ai_enabled'] = ai_on
        st['latte_ai_enabled'] = bool(latte_coach and latte_coach.enabled)
        st['guest_name'] = g_prof['name']
        st['guest'] = g_prof
        st['space'] = spaces.public_space(db, space, is_owner=is_owner)
        st['my_space'] = my_space
        return st

    def _status_etag(st: dict, extra: str = '') -> str:
        latest = st.get('latest')
        online = bool(latest and st['now_ms'] - int(latest.get('received_ms') or 0) <= 30000)
        key_obj = {
            'v': st.get('versions'), 'g': st.get('guest'), 'ai': st.get('ai_enabled'),
            'l': latest, 'on': online, 'pd': st.get('pending_dose'),
            'pa': st.get('pending_ai'), 'rb': st.get('running_brew_id'),
            'sp': st.get('space'), 'ms': st.get('my_space'), 'x': extra,
        }
        return cache_media.make_etag(json.dumps(key_obj, sort_keys=True, separators=(',', ':')).encode('utf-8'))

    def _load_detail(db, bid: int, *, compact: bool, cid: str, ai_on: bool,
                     no_bean_card: bool = False, bean_map: dict | None = None, space_id: int = 0, user_id: int = 0) -> dict:
        sc = ai_review.read_kv(db, f'share_card:{bid}')
        res = notebook.brew_detail(
            db, bid, compact=compact, client_id=cid,
            no_bean_card=no_bean_card, db_path=store.path,
            bean_map=bean_map, points_cache=store.points_cache, share_card=sc, space_id=space_id, user_id=user_id,
        )
        res['ai_enabled'] = ai_on
        res['share_card'] = sc
        if sc is None and res.get('comments'):
            schedule_share_card(bid)
        return res

    def _build_bootstrap(db, query: str, ai_on: bool, guest_profile: dict,
                         space: dict, is_owner: bool, my_space: dict | None, user_id: int = 0) -> tuple[dict, str]:
        sid = int(space['id'])
        qs = parse_qs(query)
        req_bid = _parse_int_param(qs, 'brew')
        cid = guest_profile.get('client_id') or ''
        b_list = store.cached_list_brews(db, space_id=sid)
        bean_list = store.cached_list_beans(db, space_id=sid)
        st = _attach_status_ctx(db, store.cached_overview(db, space_id=sid), ai_on, guest_profile, space, is_owner, my_space)
        adv = store.cached_advisor(db, space_id=sid)
        maybe_schedule_daily_advisor(bool(bean_list), adv, space_id=sid)

        brews_v = (qs.get('brews_v') or [''])[0]
        beans_v = (qs.get('beans_v') or [''])[0]
        latte_v = (qs.get('latte_v') or [''])[0]
        detail_id_q = _parse_int_param(qs, 'detail_id')
        target = next((b for b in b_list if b['id'] == req_bid), None) if req_bid else None
        first = target or next((b for b in b_list if not b['practice']), b_list[0] if b_list else None)
        first_id = first['id'] if first else None

        if brews_v and beans_v and brews_v == st['versions']['brews'] and beans_v == st['versions']['beans'] and (not latte_v or latte_v == st['versions']['latte']) and (not detail_id_q or detail_id_q == first_id):
            etag = _status_etag(st, extra=f"boot-u:{sid}:{first_id}")
            return {'unchanged': True, 'status': st}, etag

        bean_map = {b['id']: b for b in bean_list}
        detail = _load_detail(db, first_id, compact=True, cid=cid, ai_on=ai_on, bean_map=bean_map, space_id=sid, user_id=user_id) if first_id else None
        l_list = store.cached_list_latte_arts(db, client_id=cid, space_id=sid)
        result = {'status': st, 'brews': b_list, 'beans': bean_list, 'latte_arts': l_list, 'detail': detail, 'advisor': adv}
        etag = _status_etag(st, extra=f"boot:{sid}:{asset_ver}:{first_id}:{detail['ver'] if detail else ''}")
        return result, etag

    class _PooledHTTPServer(ThreadingHTTPServer):
        daemon_threads = True
        request_queue_size = 64
        allow_reuse_address = True

        def server_close(self):
            try:
                store.close()
            finally:
                super().server_close()

    class Handler(BaseHTTPRequestHandler):
        protocol_version = "HTTP/1.1"
        disable_nagle_algorithm = True

        def setup(self):
            super().setup()
            self.connection.settimeout(65)

        def _accepts_gzip(self) -> bool:
            return "gzip" in (self.headers.get("Accept-Encoding") or "").lower()

        def reply(self, status, value, cookie=None, mime="application/json", cache="no-store",
                  etag=None, gz_body=None, vary_accept=False, location=None):
            head_only = getattr(self, "_head_only", False)
            body = value if isinstance(value, bytes) else json.dumps(value, separators=(",", ":")).encode("utf-8")
            content_encoding = None
            out_body = body
            if status == 200 and body and self._accepts_gzip():
                if gz_body is not None:
                    out_body = gz_body
                    content_encoding = "gzip"
                elif len(body) >= 512 and cache_media.is_compressible(mime):
                    out_body = cache_media.gzip_bytes(body)
                    content_encoding = "gzip"

            try:
                phrase = HTTPStatus(status).phrase
            except ValueError:
                phrase = "OK"
            if status >= 400:
                self.close_connection = True
            self.log_request(status, len(out_body))

            hdrs = [f"{self.protocol_version} {status} {phrase}", f"Date: {self.date_time_string()}"]
            if self.close_connection:
                hdrs.append("Connection: close")
            if location:
                hdrs.append(f"Location: {location}")
            hdrs.extend([
                f"Content-Type: {mime}",
                f"Content-Length: {len(out_body)}",
                f"Cache-Control: {cache}",
            ])
            if etag:
                hdrs.append(f"ETag: {etag}")
            if content_encoding:
                hdrs.append(f"Content-Encoding: {content_encoding}")
            vary_parts = []
            if content_encoding:
                vary_parts.append("Accept-Encoding")
            if vary_accept:
                vary_parts.append("Accept")
            if vary_parts:
                hdrs.append("Vary: " + ", ".join(vary_parts))
            hdrs.append("X-Content-Type-Options: nosniff")
            hdrs.append("Referrer-Policy: no-referrer")
            hdrs.append(f"Content-Security-Policy: {csp_header}")
            cookies = [cookie] if isinstance(cookie, str) else [c for c in (cookie or ()) if c]
            for ck in cookies:
                hdrs.append(f"Set-Cookie: {ck}")

            head_bytes = ("\r\n".join(hdrs) + "\r\n\r\n").encode("latin-1")
            if head_only or not out_body:
                self.wfile.write(head_bytes)
            else:
                self.wfile.write(head_bytes + out_body)

        def _reply_json_etag(self, obj, etag: str, cookie=None, cache="private, no-cache",
                             raw: bytes | None = None, gz: bytes | None = None):
            if cookie is None and _etag_matches(self.headers.get("If-None-Match"), etag):
                self.reply(304, b"", mime="application/json", cache=cache, etag=etag)
                return
            payload = raw if raw is not None else json.dumps(obj, separators=(",", ":")).encode("utf-8")
            self.reply(200, payload, cookie=cookie, mime="application/json", cache=cache, etag=etag, gz_body=gz)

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
            cid = hdr_cid or cookie_cid or secrets.token_hex(16)
            set_cookie = None if cookie_cid == cid else f'bookoo_guest_id={cid}; Path=/; Max-Age=31536000; SameSite=Lax'
            return cid, set_cookie

        def do_HEAD(self):
            self._head_only = True
            try:
                self.do_GET()
            finally:
                self._head_only = False

        def do_GET(self):
            parts = urlsplit(self.path)
            raw_route = parts.path
            qs = parse_qs(parts.query)

            if raw_route == '/' and (qs.get('shell') == ['1']):
                if not self.notebook_authorized():
                    self.reply(401, {'error': '请使用私人入口登录'})
                    return
                sh_cache = 'no-cache' if public_notebook else 'private, no-store'
                if public_notebook and _etag_matches(self.headers.get('If-None-Match'), shell_etag):
                    self.reply(304, b'', mime='text/html; charset=utf-8', cache=sh_cache, etag=shell_etag)
                    return
                self.reply(200, shell_raw, mime='text/html; charset=utf-8', cache=sh_cache,
                           etag=(shell_etag if public_notebook else None), gz_body=shell_gz)
                return

            if raw_route in static_assets and raw_route != '/':
                data, gz, mime, immutable = static_assets[raw_route]
                etag = f'"{asset_ver}"'
                if _etag_matches(self.headers.get('If-None-Match'), etag):
                    self.reply(304, b'', mime=mime, cache='no-cache', etag=etag)
                    return
                cache = 'public, max-age=31536000, immutable' if (immutable and f'v={asset_ver}' in parts.query) else 'no-cache'
                self.reply(200, data, mime=mime, cache=cache, etag=etag, gz_body=gz)
                return

            if raw_route == '/healthz':
                self.reply(200, {'status': 'ok'})
                return

            if raw_route in ('/v1/firmware/manifest', '/v1/firmware/binary'):
                auth = self.headers.get('Authorization', '').encode()
                if not hmac.compare_digest(auth, ('Bearer ' + token).encode()):
                    self.reply(401, {'error': 'unauthorized'})
                    return
                info, bin_path = _read_ota_release()
                if raw_route == '/v1/firmware/manifest':
                    fw_ver = (self.headers.get('X-Firmware-Version') or '').strip()[:64]
                    if fw_ver:
                        logging.info("OTA manifest check from fw=%s (staged=%s)", fw_ver, info['version'] if info else 'none')
                    self.reply(200, info or {'version': '', 'sha256': '', 'size': 0}, cache='no-store')
                    return
                if not info or not bin_path:
                    self.reply(404, {'error': 'no firmware staged'}, cache='no-store')
                    return
                raw_bin = bin_path.read_bytes()
                self.send_response(200)
                self.send_header('Content-Type', 'application/octet-stream')
                self.send_header('Content-Length', str(len(raw_bin)))
                self.send_header('Cache-Control', 'no-store')
                self.send_header('X-Firmware-Version', info['version'])
                self.send_header('X-Firmware-Sha256', info['sha256'])
                self.end_headers()
                self.wfile.write(raw_bin)
                return

            if raw_route == '/api/usage':
                auth = self.headers.get('Authorization', '').encode()
                valid_tokens = [t for t in (token, notebook_token) if t]
                if not any(hmac.compare_digest(auth, ('Bearer ' + t).encode()) for t in valid_tokens):
                    self.reply(401, {'error': '需要管理员鉴权'})
                    return
                with closing(store.connect()) as db:
                    self.reply(200, usage_ledger.usage_summary(db))
                return

            cid, g_cookie = self.resolve_guest_id()
            cookie_hdr = self.headers.get('Cookie', '')
            owner_hdr = (self.headers.get('X-Space-Owner') or '').strip()
            try:
                space, route, is_owner, redir_slug = spaces.resolve_request_space(
                    store, raw_route, cid, cookie_hdr, space_secret, owner_header=owner_hdr
                )
            except LookupError:
                self.reply(404, {'error': '吧台不存在'})
                return

            if redir_slug:
                loc = f"{redir_slug}/" + (f"?{parts.query}" if parts.query else "")
                self.reply(308, b'', mime='text/plain', location=loc)
                return

            if route == '/' and self.notebook_authorized():
                ip_name = self.ip_guest_name()
                ai_on = bool(reviewer and reviewer.enabled)
                sid = int(space['id'])
                try:
                    uid = email_auth.parse_user_id(cookie_hdr, space_secret) if email_auth_enabled else 0
                    with closing(store.connect()) as db:
                        g_prof = notebook.get_guest_profile(db, cid, ip_name, space_id=sid, user_id=uid)
                        my_sp = spaces.get_my_space(db, cid, cookie_hdr, space_secret)
                        boot, boot_etag = _build_bootstrap(db, parts.query, ai_on, g_prof, space, is_owner, my_sp, user_id=uid)
                    page_cache = 'private, no-cache' if public_notebook else 'private, no-store'
                    if public_notebook and g_cookie is None and _etag_matches(self.headers.get('If-None-Match'), boot_etag):
                        self.reply(304, b'', mime='text/html; charset=utf-8', cache=page_cache, etag=boot_etag)
                        return
                    pref, suff = (space_prefix, space_suffix) if sid > 0 else (auth_prefix, auth_suffix)
                    page = (pref + '<script id="boot-data" type="application/json">' + _html_safe_json(boot) + '</script>\n' + suff).encode('utf-8')
                    self.reply(200, page, cookie=g_cookie, mime='text/html; charset=utf-8',
                               cache=page_cache, etag=(boot_etag if public_notebook else None))
                    return
                except sqlite3.Error:
                    logging.exception('inline bootstrap failed; serving static shell')

            if route == '/':
                data, gz, mime, _ = static_assets['/']
                etag = f'"{asset_ver}"'
                if _etag_matches(self.headers.get('If-None-Match'), etag):
                    self.reply(304, b'', mime=mime, cache='no-cache', etag=etag)
                    return
                self.reply(200, data, mime=mime, cache='no-cache', etag=etag, gz_body=gz)
                return

            if not route.startswith('/api/'):
                self.reply(404, {'error': 'not found'})
                return

            if not self.notebook_authorized():
                self.reply(401, {'error': '请使用私人入口登录'})
                return

            try:
                self._handle_api_get(route, parts.query, qs, space, is_owner, cid, g_cookie, cookie_hdr)
            except LookupError:
                self.reply(404, {'error': '记录不存在'})
            except sqlite3.Error:
                logging.exception('notebook read failure')
                self.reply(503, {'error': '暂时无法读取，请稍后重试'})

        def _handle_api_get(self, route: str, query: str, qs: dict, space: dict, is_owner: bool,
                            cid: str, g_cookie, cookie_hdr: str):
            ip_name = self.ip_guest_name()
            ai_on = bool(reviewer and reviewer.enabled)
            sid = int(space['id'])

            if route == '/api/sync':
                self._handle_sync(query, qs, cid, g_cookie, cookie_hdr, ip_name, ai_on, space, is_owner)
                return

            m_bimg = RE_BEAN_IMAGE.fullmatch(route)
            if m_bimg:
                with closing(store.connect()) as db:
                    mpath, ext = beans.resolve_image_path(db, store.path, int(m_bimg.group(1)), space_id=sid)
                self._reply_media(mpath, ext, query, qs)
                return

            m_bart = RE_BEAN_ART.fullmatch(route)
            if m_bart:
                with closing(store.connect()) as db:
                    mpath, ext = bean_art.resolve_art_path(db, store.path, int(m_bart.group(1)), space_id=sid)
                self._reply_media(mpath, ext, query, qs)
                return

            m_cmed = RE_COMMENT_MEDIA.fullmatch(route)
            if m_cmed:
                with closing(store.connect()) as db:
                    mpath, ext = comment_coach_mod.resolve_comment_media_path(
                        db, store.path, int(m_cmed.group(1)), m_cmed.group(2), space_id=sid
                    )
                self._reply_media(mpath, ext, query, qs)
                return

            m_sbmed = RE_SHARED_BEAN_MEDIA.fullmatch(route)
            if m_sbmed:
                with closing(store.connect()) as db:
                    mpath, ext = shared_beans.resolve_shared_media(db, store.path, m_sbmed.group(1), m_sbmed.group(2))
                self._reply_media(mpath, ext, query, qs)
                return

            m_limg = latte_art.RE_LATTE_IMAGE.fullmatch(route)
            if m_limg:
                with closing(store.connect()) as db:
                    mpath, ext = latte_art.resolve_latte_image_path(db, store.path, int(m_limg.group(1)), space_id=sid)
                self._reply_media(mpath, ext, query, qs)
                return

            with closing(store.connect()) as db:
                uid = email_auth.parse_user_id(cookie_hdr, space_secret) if email_auth_enabled else 0
                owner_hdr = (self.headers.get('X-Space-Owner') or '').strip()
                heal_cookie = spaces.heal_owner_cookie(
                    space, is_owner, cookie_hdr, space_secret, client_id=cid, owner_header=owner_hdr
                )
                resp_cookies = [c for c in (g_cookie, heal_cookie) if c] or None
                if route == '/api/auth/me':
                    if not email_auth_enabled:
                        raise LookupError()
                    u = email_auth.get_user(db, uid)
                    my_sp = spaces.get_my_space(db, cid, cookie_hdr, space_secret, owner_header=owner_hdr)
                    self.reply(200, {'enabled': True, 'user': u, 'my_space': my_sp}, cookie=resp_cookies)
                    return

                if route == '/api/status':
                    g_prof = notebook.get_guest_profile(db, cid, ip_name, space_id=sid, user_id=uid)
                    my_sp = spaces.get_my_space(db, cid, cookie_hdr, space_secret, owner_header=owner_hdr)
                    result = _attach_status_ctx(db, store.cached_overview(db, space_id=sid), ai_on, g_prof, space, is_owner, my_sp)
                    self._reply_json_etag(result, _status_etag(result), cookie=resp_cookies)
                    return

                if route == '/api/bootstrap':
                    g_prof = notebook.get_guest_profile(db, cid, ip_name, space_id=sid, user_id=uid)
                    my_sp = spaces.get_my_space(db, cid, cookie_hdr, space_secret, owner_header=owner_hdr)
                    result, etag = _build_bootstrap(db, query, ai_on, g_prof, space, is_owner, my_sp, user_id=uid)
                    self._reply_json_etag(result, etag, cookie=resp_cookies)
                    return

                if route == '/api/brews':
                    ckey = f'api:brews:{sid}'
                    hit = store.cache.get_encoded(ckey)
                    if hit is not None:
                        self._reply_json_etag(None, hit[2], raw=hit[0], gz=hit[1])
                        return
                    stamp = store.stamp()
                    result = store.cached_list_brews(db, space_id=sid)
                    raw = json.dumps(result, separators=(',', ':')).encode('utf-8')
                    gz = cache_media.gzip_bytes(raw) if len(raw) >= 512 else None
                    etag = cache_media.make_etag(raw)
                    if not any(b['status'] == 'running' for b in result):
                        store.cache.set_encoded(ckey, stamp, raw, gz, etag)
                    self._reply_json_etag(None, etag, raw=raw, gz=gz)
                    return

                if route == '/api/brews/batch':
                    raw_ids = (qs.get('ids') or [''])[0]
                    ids = [int(x) for x in raw_ids.split(',') if x.strip().isdigit() and int(x.strip()) > 0][:10]
                    compact = 'compact=0' not in query
                    no_bc = ('no_bean_card=1' in query) or ('lean=1' in query)
                    items = notebook.batch_brew_details(
                        db, ids, compact=compact, client_id=cid, no_bean_card=no_bc,
                        db_path=store.path, points_cache=store.points_cache, ai_enabled=ai_on, space_id=sid, user_id=uid,
                    )
                    raw = json.dumps({'items': items}, separators=(',', ':')).encode('utf-8')
                    self._reply_json_etag(None, cache_media.make_etag(raw), raw=raw)
                    return

                m_bid = RE_BREW_ID.fullmatch(route)
                if m_bid:
                    compact = 'compact=1' in query
                    no_bc = ('no_bean_card=1' in query) or ('lean=1' in query)
                    bid = int(m_bid.group(1))
                    result = _load_detail(db, bid, compact=compact, cid=cid, ai_on=ai_on, no_bean_card=no_bc, space_id=sid, user_id=uid)
                    raw = json.dumps(result, separators=(',', ':')).encode('utf-8')
                    self._reply_json_etag(None, cache_media.make_etag(raw), raw=raw)
                    return

                if route == '/api/beans':
                    ckey = f'api:beans:{sid}'
                    hit = store.cache.get_encoded(ckey)
                    if hit is not None:
                        self._reply_json_etag(None, hit[2], raw=hit[0], gz=hit[1])
                        return
                    stamp = store.stamp()
                    result = store.cached_list_beans(db, space_id=sid)
                    raw = json.dumps(result, separators=(',', ':')).encode('utf-8')
                    gz = cache_media.gzip_bytes(raw) if len(raw) >= 512 else None
                    etag = cache_media.make_etag(raw)
                    if not any(b['ai_status'] == 'pending' or b['art_status'] == 'pending' for b in result):
                        store.cache.set_encoded(ckey, stamp, raw, gz, etag)
                    self._reply_json_etag(None, etag, raw=raw, gz=gz)
                    return

                if route == '/api/beans/advisor':
                    adv = store.cached_advisor(db, space_id=sid)
                    has_beans = bool(store.cached_list_beans(db, space_id=sid))
                    maybe_schedule_daily_advisor(has_beans, adv, space_id=sid)
                    result = adv or {}
                    raw = json.dumps(result, separators=(',', ':')).encode('utf-8')
                    self._reply_json_etag(None, cache_media.make_etag(raw), raw=raw)
                    return

                if route == '/api/shared-beans/featured':
                    items = shared_beans.list_featured_beans(db, limit=4)
                    raw = json.dumps({'items': items}, separators=(',', ':')).encode('utf-8')
                    self._reply_json_etag(None, cache_media.make_etag(raw), raw=raw)
                    return

                m_sb = RE_SHARED_BEAN.fullmatch(route)
                if m_sb:
                    result = shared_beans.get_shared_bean_hub(
                        db, store.path, shared_code=m_sb.group(1), space_id=sid, client_id=cid, user_id=uid,
                        points_cache=store.points_cache,
                    )
                    raw = json.dumps(result, separators=(',', ':')).encode('utf-8')
                    self._reply_json_etag(None, cache_media.make_etag(raw), raw=raw)
                    return

                m_bsh = RE_BEAN_SHARED.fullmatch(route)
                if m_bsh:
                    result = shared_beans.get_shared_bean_hub(
                        db, store.path, bean_id=int(m_bsh.group(1)), space_id=sid, client_id=cid, user_id=uid,
                        points_cache=store.points_cache,
                    )
                    raw = json.dumps(result, separators=(',', ':')).encode('utf-8')
                    self._reply_json_etag(None, cache_media.make_etag(raw), raw=raw)
                    return

                m_bean = RE_BEAN_ID.fullmatch(route)
                if m_bean:
                    result = beans.get_bean(db, int(m_bean.group(1)), db_path=store.path, space_id=sid)
                    raw = json.dumps(result, separators=(',', ':')).encode('utf-8')
                    self._reply_json_etag(None, cache_media.make_etag(raw), raw=raw)
                    return

                if route == '/api/latte':
                    result = store.cached_list_latte_arts(db, client_id=cid, space_id=sid)
                    raw = json.dumps(result, separators=(',', ':')).encode('utf-8')
                    self._reply_json_etag(None, cache_media.make_etag(raw), cookie=g_cookie, raw=raw)
                    return

                raise LookupError()

        def _handle_sync(self, query: str, qs: dict, cid: str, g_cookie, cookie_hdr: str,
                         ip_name: str, ai_on: bool, space: dict, is_owner: bool):
            sid = int(space['id'])
            uid = email_auth.parse_user_id(cookie_hdr, space_secret) if email_auth_enabled else 0
            owner_hdr = (self.headers.get('X-Space-Owner') or '').strip()
            heal_cookie = spaces.heal_owner_cookie(
                space, is_owner, cookie_hdr, space_secret, client_id=cid, owner_header=owner_hdr
            )
            brews_v = (qs.get('brews_v') or [''])[0]
            beans_v = (qs.get('beans_v') or [''])[0]
            latte_v = (qs.get('latte_v') or [''])[0]
            req_bid = _parse_int_param(qs, 'brew')
            detail_v = (qs.get('detail_v') or [''])[0]
            no_bc = ('no_bean_card=1' in query) or ('lean=1' in query)
            try:
                wait_s = min(12.0, max(0.0, float((qs.get('wait') or ['0'])[0])))
            except ValueError:
                wait_s = 0.0

            def _snapshot():
                gen = store.stamp()[0]
                with closing(store.connect()) as db:
                    g_prof = notebook.get_guest_profile(db, cid, ip_name, space_id=sid, user_id=uid)
                    my_sp = spaces.get_my_space(db, cid, cookie_hdr, space_secret, owner_header=owner_hdr)
                    b_list = store.cached_list_brews(db, space_id=sid)
                    ov = store.cached_overview(db, space_id=sid)
                    st = _attach_status_ctx(db, ov, ai_on, g_prof, space, is_owner, my_sp)
                    cur_bv = st['versions']['brews']
                    cur_bnv = st['versions']['beans']
                    cur_lv = st['versions']['latte']
                    target_b = next((b for b in b_list if b['id'] == req_bid), None) if req_bid else None
                    cur_dv = target_b['ver'] if target_b else ''
                    b_chg = brews_v != cur_bv
                    bn_chg = beans_v != cur_bnv
                    l_chg = bool(latte_v and latte_v != cur_lv)
                    d_chg = bool(req_bid and cur_dv and detail_v != cur_dv)
                    unchanged = not (b_chg or bn_chg or l_chg or d_chg)
                    adv = store.cached_advisor(db, space_id=sid)
                    maybe_schedule_daily_advisor(bool(st['stats']['beans']), adv, space_id=sid)
                    if unchanged:
                        return gen, unchanged, st, b_list, None, None, None, None, cur_dv, b_chg, bn_chg, l_chg, d_chg
                    bean_list = store.cached_list_beans(db, space_id=sid) if bn_chg else None
                    l_list = store.cached_list_latte_arts(db, client_id=cid, space_id=sid) if l_chg else None
                    detail = None
                    if req_bid and (d_chg or (b_chg and not detail_v)):
                        bmap = {b['id']: b for b in bean_list} if bean_list is not None else None
                        try:
                            detail = _load_detail(db, req_bid, compact=True, cid=cid, ai_on=ai_on,
                                                  no_bean_card=no_bc, bean_map=bmap, space_id=sid, user_id=uid)
                            cur_dv = detail['ver']
                        except LookupError:
                            detail = None
                    return gen, unchanged, st, b_list, bean_list, l_list, adv, detail, cur_dv, b_chg, bn_chg, l_chg, d_chg

            gen, unchanged, st, b_list, bean_list, l_list, adv, detail, cur_dv, b_chg, bn_chg, l_chg, d_chg = _snapshot()
            if wait_s > 0 and unchanged:
                if store.wait_for_change(gen, wait_s):
                    gen, unchanged, st, b_list, bean_list, l_list, adv, detail, cur_dv, b_chg, bn_chg, l_chg, d_chg = _snapshot()

            payload = {
                'unchanged': unchanged,
                'status': st,
                'versions': {'brews': st['versions']['brews'], 'beans': st['versions']['beans'], 'latte': st['versions']['latte'], 'detail': cur_dv},
            }
            if b_chg:
                payload['brews'] = b_list
            if bn_chg:
                payload['beans'] = bean_list
                payload['advisor'] = adv
            if l_chg:
                payload['latte_arts'] = l_list
            if detail is not None:
                payload['detail'] = detail

            etag = _status_etag(st, extra=f"sync:{sid}:{int(unchanged)}:{req_bid}:{cur_dv}:{int(b_chg)}:{int(bn_chg)}:{int(l_chg)}")
            sync_cookies = [c for c in (g_cookie, heal_cookie) if c] or None
            if wait_s == 0 and sync_cookies is None and _etag_matches(self.headers.get('If-None-Match'), etag):
                self.reply(304, b'', mime='application/json', cache='private, no-cache', etag=etag)
                return
            self.reply(200, payload, cookie=sync_cookies, mime='application/json', cache='private, no-cache', etag=etag)

        def _reply_media(self, path: Path, ext: str, query: str, qs: dict):
            w = _parse_thumb_width(qs)
            fmt_webp = (qs.get('fmt') == ['webp'])
            accept = (self.headers.get('Accept') or '').lower()
            want_webp = fmt_webp or ('image/webp' in accept)
            data, mime, etag, vary_accept = cache_media.DEFAULT_MEDIA_CACHE.read_variant(
                path, ext, width=w, want_webp=want_webp, negotiated_accept=(not fmt_webp),
            )
            scope = 'public' if public_notebook else 'private'
            m_cache = f'{scope}, max-age=31536000, immutable' if 'v=' in query else f'{scope}, max-age=86400'
            if _etag_matches(self.headers.get('If-None-Match'), etag):
                self.reply(304, b'', mime=mime, cache=m_cache, etag=etag, vary_accept=vary_accept)
                return
            self.reply(200, data, mime=mime, cache=m_cache, etag=etag, vary_accept=vary_accept)

        def notebook_authorized(self):
            if public_notebook:
                return True
            try:
                cookies = SimpleCookie(self.headers.get('Cookie', ''))
                value = cookies['bookoo_notebook'].value if 'bookoo_notebook' in cookies else ''
                return bool(notebook_token) and hmac.compare_digest(value.encode(), notebook_token.encode())
            except CookieError:
                return False

        def notebook_post(self):
            if self.headers.get('X-Notebook') != '1':
                self.reply(403, {'error': '请求来源不符'})
                return
            parts = urlsplit(self.path)
            cid, g_cookie = self.resolve_guest_id()
            cookie_hdr = self.headers.get('Cookie', '')
            owner_hdr = (self.headers.get('X-Space-Owner') or '').strip()
            try:
                space, route, is_owner, redir_slug = spaces.resolve_request_space(
                    store, parts.path, cid, cookie_hdr, space_secret, owner_header=owner_hdr
                )
            except LookupError:
                self.reply(404, {'error': '吧台不存在'})
                return
            if redir_slug or not route.startswith('/api/'):
                self.reply(404, {'error': 'not found'})
                return
            compact = 'compact=1' in parts.query
            lite = 'lite=1' in parts.query
            if route != '/api/login' and not self.notebook_authorized():
                self.reply(401, {'error': '请重新登录'})
                return
            try:
                size = int(self.headers.get('Content-Length', '0'))
                allows_img = (
                    route == '/api/beans'
                    or route == '/api/latte'
                    or bool(RE_BEAN_ID.fullmatch(route))
                    or bool(RE_BREW_COMMENTS.fullmatch(route))
                )
                max_len = MAX_BEAN_BODY if allows_img else (MAX_BODY if route == '/api/brews/manual' else 16000)
                if not 0 < size <= max_len or self.headers.get('Transfer-Encoding') or self.headers.get('Content-Type', '').split(';')[0] != 'application/json':
                    raise ValueError()
                body = json.loads(self.rfile.read(size))
                self._handle_api_post(route, parts.query, compact, lite, body, space, is_owner, cid, g_cookie, cookie_hdr)
            except spaces.SpaceForbiddenError as e:
                self.reply(403, {'error': str(e)})
            except PermissionError as e:
                self.reply(429, {'error': str(e)})
            except RuntimeError as e:
                self.reply(503, {'error': str(e)})
            except (ValueError, UnicodeError, RecursionError) as e:
                msg = str(e) if (isinstance(e, ValueError) and str(e) and any('\u4e00' <= ch <= '\u9fff' for ch in str(e))) else '内容格式不正确或超出长度限制'
                if route == '/api/spaces':
                    logging.info('SPACE_CREATE_400 space=%s msg=%s', space.get('slug', 'main'), msg)
                self.reply(400, {'error': msg})
            except LookupError:
                self.reply(404, {'error': '记录不存在'})
            except sqlite3.Error:
                logging.exception('notebook write failure')
                self.reply(503, {'error': '保存失败，请重试；你填写的内容仍保留在页面'})

        def _handle_api_post(self, route: str, query: str, compact: bool, lite: bool, body,
                             space: dict, is_owner: bool, cid: str, g_cookie, cookie_hdr: str):
            ai_on = bool(reviewer and reviewer.enabled)
            sid = int(space['id'])

            if route == '/api/login':
                supplied = body.get('key') if isinstance(body, dict) else None
                if not isinstance(supplied, str) or not notebook_token or not hmac.compare_digest(supplied.encode(), notebook_token.encode()):
                    self.reply(401, {'error': '访问码不正确'})
                    return
                self.reply(200, {'ok': True}, cookie=f'bookoo_notebook={notebook_token}; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=2592000')
                return

            if route.startswith('/api/auth/'):
                if not email_auth_enabled:
                    self.reply(404, {'error': 'not found'})
                    return
                ip_raw = (self.headers.get('X-Forwarded-For', '').split(',')[0].strip()
                          or self.headers.get('X-Real-IP', '').strip() or self.client_address[0])
                if route == '/api/auth/email/request':
                    if not isinstance(body, dict):
                        raise ValueError('参数格式不正确')
                    with closing(store.connect()) as db:
                        res = email_auth.request_email_code(
                            db, body.get('email', ''), client_id=cid, ip_raw=ip_raw,
                            secret=space_secret, sender=email_sender,
                        )
                    self.reply(200, res, cookie=g_cookie)
                    return
                if route == '/api/auth/email/verify':
                    if not isinstance(body, dict):
                        raise ValueError('参数格式不正确')
                    with closing(store.connect()) as db:
                        res, u_cookie = email_auth.verify_email_code(
                            db, body.get('email', ''), body.get('code', ''),
                            client_id=cid, secret=space_secret,
                        )
                        store.bump()
                    self.reply(200, res, cookie=[g_cookie, u_cookie])
                    return
                if route == '/api/auth/logout':
                    self.reply(200, {'ok': True}, cookie=[g_cookie, email_auth.make_clear_user_cookie()])
                    return
                self.reply(404, {'error': 'not found'})
                return

            if route == '/api/client-error':
                ip_raw = (self.headers.get('X-Forwarded-For', '').split(',')[0].strip()
                          or self.headers.get('X-Real-IP', '').strip() or self.client_address[0])
                ua = self.headers.get('User-Agent', '')
                with closing(store.connect()) as db:
                    rec = spaces.record_client_error(db, sid, body, ua=ua, ip_raw=ip_raw)
                if rec:
                    logging.warning('CLIENT_ERR space=%s kind=%s ua=%s path=%s msg=%s src=%s',
                                    'main' if sid == 0 else f'bar#{sid}', rec['kind'], rec['ua'], rec['path'], rec['message'], rec['source'])
                self.reply(200, {'ok': True})
                return

            if route == '/api/event':
                ip_raw = (self.headers.get('X-Forwarded-For', '').split(',')[0].strip()
                          or self.headers.get('X-Real-IP', '').strip() or self.client_address[0])
                ua = self.headers.get('User-Agent', '')
                with closing(store.connect()) as db:
                    spaces.record_ux_event(db, sid, body, ua=ua, client_id=cid, ip_raw=ip_raw)
                self.reply(200, {'ok': True})
                return

            if route.startswith('/api/space'):
                ip_raw = (self.headers.get('X-Forwarded-For', '').split(',')[0].strip()
                          or self.headers.get('X-Real-IP', '').strip() or self.client_address[0])
                sp_res = spaces.handle_space_post(
                    store, route, body, space=space, client_id=cid, ip_raw=ip_raw,
                    is_owner=is_owner, secret=space_secret, cookie_header=cookie_hdr,
                )
                if sp_res is not None:
                    payload, sp_cookie = sp_res
                    self.reply(200, payload, cookie=[g_cookie, sp_cookie])
                    return

            if route == '/api/guest':
                if not isinstance(body, dict):
                    raise ValueError()
                ip_name = self.ip_guest_name()
                with closing(store.connect()) as db:
                    prof = notebook.save_guest_profile(
                        db, cid, body.get('nickname', ''), ip_name,
                        claim_ids=body.get('claim_comment_ids'),
                        claim_ip_legacy=bool(body.get('claim_ip_legacy')),
                        claim_legacy_authors=body.get('claim_legacy_authors'),
                    )
                    store.bump()
                    prof['_versions'] = store.current_versions(db, space_id=sid)
                for bid in (prof.pop('affected_brews', None) or [])[:3]:
                    schedule_share_card(int(bid))
                self.reply(200, prof, cookie=g_cookie)
                return

            m_res = manual_brew.handle_manual_post(
                store, route, body, space_id=sid, client_id=cid, is_owner=is_owner,
                ai_on=ai_on, reviewer=reviewer, schedule_advisor=schedule_advisor,
            )
            if m_res is not None:
                self.reply(200, m_res, cookie=g_cookie)
                return

            m = RE_BREW_ID.fullmatch(route)
            if m:
                brew_id = int(m.group(1))
                uid = email_auth.parse_user_id(cookie_hdr, space_secret) if email_auth_enabled else 0
                with closing(store.connect()) as db:
                    notebook.annotate(db, brew_id, body, space_id=sid, is_owner=is_owner)
                    store.bump()
                    result = _load_detail(db, brew_id, compact=compact, cid=cid, ai_on=ai_on, space_id=sid, user_id=uid)
                    result['_versions'] = store.current_versions(db, space_id=sid)
                if isinstance(body, dict) and ('dose_g' in body or 'bean_id' in body):
                    schedule_advisor(space_id=sid)
                self.reply(200, result)
                return

            m = RE_BREW_COMMENTS.fullmatch(route)
            if m:
                brew_id = int(m.group(1))
                ip_name = self.ip_guest_name()
                uid = email_auth.parse_user_id(cookie_hdr, space_secret) if email_auth_enabled else 0
                with closing(store.connect()) as db:
                    prof = notebook.get_guest_profile(db, cid, ip_name, space_id=sid, user_id=uid)
                    if isinstance(body, dict):
                        body = dict(body)
                        if prof['custom']:
                            body['author'] = prof['name']
                        elif not str(body.get('author') or '').strip():
                            body['author'] = prof['name']
                    created = notebook.add_comment(db, brew_id, body, db_path=store.path, client_id=cid, space_id=sid, user_id=uid)
                store.bump()
                if comment_coach and comment_coach.enabled:
                    try:
                        comment_coach.schedule(brew_id, created['id'])
                    except (PermissionError, RuntimeError, LookupError):
                        pass
                schedule_share_card(brew_id)
                with closing(store.connect()) as db:
                    if lite:
                        result = self._lite_comments_reply(db, brew_id, cid, sid, user_id=uid)
                    else:
                        result = _load_detail(db, brew_id, compact=compact, cid=cid, ai_on=ai_on, space_id=sid, user_id=uid)
                        result['_versions'] = store.current_versions(db, space_id=sid)
                self.reply(200, result, cookie=g_cookie)
                return

            m = RE_BREW_COMMENT_DEL.fullmatch(route)
            if m:
                brew_id, comment_id = int(m.group(1)), int(m.group(2))
                uid = email_auth.parse_user_id(cookie_hdr, space_secret) if email_auth_enabled else 0
                with closing(store.connect()) as db:
                    notebook.delete_comment(db, brew_id, comment_id, db_path=store.path,
                                            space_id=sid, client_id=cid, is_owner=is_owner, user_id=uid)
                store.bump()
                schedule_share_card(brew_id)
                with closing(store.connect()) as db:
                    if lite:
                        result = self._lite_comments_reply(db, brew_id, cid, sid, user_id=uid)
                    else:
                        result = _load_detail(db, brew_id, compact=compact, cid=cid, ai_on=ai_on, space_id=sid, user_id=uid)
                        result['_versions'] = store.current_versions(db, space_id=sid)
                self.reply(200, result)
                return

            m = RE_BREW_COMMENT_RETRY.fullmatch(route)
            if m:
                brew_id, comment_id = int(m.group(1)), int(m.group(2))
                uid = email_auth.parse_user_id(cookie_hdr, space_secret) if email_auth_enabled else 0
                if not comment_coach or not comment_coach.enabled:
                    self.reply(503, {'error': 'AI 回复尚未启用'})
                    return
                with closing(store.connect()) as db:
                    row = db.execute(
                        """SELECT c.id, c.client_id, c.user_id, c.ai_reply_status
                           FROM brew_comments c JOIN brews b ON b.id=c.brew_id
                           WHERE c.id=? AND c.brew_id=? AND b.space_id=?""",
                        (comment_id, brew_id, sid),
                    ).fetchone()
                    if not row:
                        raise LookupError('comment not found')
                    ruid = int(row['user_id'] or 0) if 'user_id' in row.keys() else 0
                    is_author = bool((cid and (row['client_id'] or '') == cid) or (uid and ruid and ruid == uid))
                    if sid > 0 and not is_owner and not is_author:
                        raise spaces.SpaceForbiddenError('仅留言本人或吧主可重发回复')
                comment_coach.schedule(brew_id, comment_id)
                with closing(store.connect()) as db:
                    if lite:
                        result = self._lite_comments_reply(db, brew_id, cid, sid, user_id=uid)
                    else:
                        result = _load_detail(db, brew_id, compact=compact, cid=cid, ai_on=ai_on, space_id=sid, user_id=uid)
                        result['_versions'] = store.current_versions(db, space_id=sid)
                self.reply(200, result, cookie=g_cookie)
                return

            m = RE_BREW_REVIEW.fullmatch(route)
            if m:
                spaces.require_operator(sid, is_owner, '仅吧主可以触发冲煮复盘')
                brew_id = int(m.group(1))
                if not reviewer or not reviewer.enabled:
                    self.reply(503, {'error': 'AI 点评尚未启用'})
                    return
                with closing(store.connect()) as db:
                    if not db.execute('SELECT 1 FROM brews WHERE id=? AND space_id=?', (brew_id, sid)).fetchone():
                        raise LookupError('brew not found')
                reviewer.schedule(brew_id, auto=False)
                with closing(store.connect()) as db:
                    result = _load_detail(db, brew_id, compact=True, cid=cid, ai_on=True, space_id=sid)
                    result['_versions'] = store.current_versions(db, space_id=sid)
                self.reply(200, result)
                return

            m = RE_BREW_SHARE.fullmatch(route)
            if m:
                brew_id = int(m.group(1))
                if not reviewer or not reviewer.enabled:
                    self.reply(503, {'error': 'AI 风味卡尚未启用'})
                    return
                force = ('force=1' in query) or (isinstance(body, dict) and bool(body.get('force')))
                if force:
                    spaces.require_operator(sid, is_owner, '仅吧主可以强制刷新共饮风味卡')
                want_async = 'async=1' in query
                with closing(store.connect()) as db:
                    if not db.execute('SELECT 1 FROM brews WHERE id=? AND space_id=?', (brew_id, sid)).fetchone():
                        raise LookupError('brew not found')
                    cached = None if (force or share_jobs.is_running(brew_id)) else ai_review.read_kv(db, f'share_card:{brew_id}')
                    has_cmt = bool(db.execute('SELECT 1 FROM brew_comments WHERE brew_id=? LIMIT 1', (brew_id,)).fetchone())
                if cached:
                    self.reply(200, cached)
                    return
                if want_async:
                    if not has_cmt:
                        raise ValueError('先让至少一位咖友写一句喝后感，再生成共饮风味卡')
                    share_jobs.schedule(brew_id, lambda: _run_share_card(brew_id, sid),
                                        on_error=lambda e: _on_share_error(brew_id, e), mark_dirty=force)
                    self.reply(202, {'status': 'pending'})
                    return
                card = share_jobs.await_or_run(brew_id, lambda: _run_share_card(brew_id, sid),
                                               on_error=lambda e: _on_share_error(brew_id, e), mark_dirty=force)
                self.reply(200, card)
                return

            if route == '/api/beans/advisor':
                spaces.require_operator(sid, is_owner, '仅吧主可以刷新豆库管家建议')
                if not reviewer or not reviewer.enabled:
                    self.reply(503, {'error': 'AI 管家尚未启用'})
                    return
                res = advisor_jobs.await_or_run(f"advisor:{sid}", lambda: _run_advisor(force=True, space_id=sid))
                self.reply(200, res)
                return

            if route == '/api/beans/import':
                spaces.require_operator(sid, is_owner, '仅吧主可以收豆入库')
                code = str((body or {}).get('shared_code') or '').strip().lower() if isinstance(body, dict) else ''
                if not shared_beans.SHARED_CODE_RE.fullmatch(code):
                    raise ValueError('同款豆链接无效')
                with closing(store.connect()) as db:
                    res = shared_beans.import_shared_bean(db, store.path, code, target_space_id=sid)
                    store.bump()
                    res['_versions'] = store.current_versions(db, space_id=sid)
                schedule_advisor(space_id=sid)
                self.reply(200, res)
                return

            m_bshare = RE_BEAN_SHARE_CODE.fullmatch(route)
            if m_bshare:
                spaces.require_operator(sid, is_owner, '仅吧主可以生成同款豆分享链接')
                bid = int(m_bshare.group(1))
                with closing(store.connect()) as db:
                    code = shared_beans.ensure_shared_code(db, bid, space_id=sid)
                    store.bump()
                    b_obj = beans.get_bean(db, bid, db_path=store.path, space_id=sid)
                    vers = store.current_versions(db, space_id=sid)
                self.reply(200, {'shared_code': code, 'bean': b_obj, '_versions': vers})
                return

            if route.startswith('/api/beans'):
                b_res = beans.handle_post(
                    store, route, body, space_id=sid, is_owner=is_owner,
                    bean_analyzer=bean_analyzer, bean_illustrator=bean_illustrator,
                    schedule_advisor=schedule_advisor,
                )
                if b_res is not None:
                    self.reply(200, b_res)
                    return

            if route.startswith('/api/latte'):
                uid = email_auth.parse_user_id(cookie_hdr, space_secret) if email_auth_enabled else 0
                with closing(store.connect()) as db:
                    g_prof = notebook.get_guest_profile(db, cid, self.ip_guest_name(), space_id=sid, user_id=uid)
                l_res = latte_art.handle_post(
                    store, route, body, client_id=cid, guest_profile=g_prof,
                    latte_coach=latte_coach, space_id=sid, is_owner=is_owner,
                )
                if l_res is not None:
                    self.reply(200, l_res, cookie=g_cookie)
                    return

            self.reply(404, {'error': 'not found'})

        def _lite_comments_reply(self, db, brew_id: int, cid: str, space_id: int = 0, user_id: int = 0) -> dict:
            row = db.execute('SELECT * FROM brews WHERE id=? AND space_id=?', (brew_id, int(space_id))).fetchone()
            if not row:
                raise LookupError('brew not found')
            comments = notebook.list_comments(db, brew_id, client_id=cid, db_path=store.path, user_id=user_id)
            review = ai_review.read_review(db, brew_id)
            sc = ai_review.read_kv(db, f'share_card:{brew_id}')
            b = notebook.public_brew(row, len(comments), review['status'] if review else None)
            ver = notebook._brew_ver(
                b, notebook._comments_sig(comments),
                review['status'] if review else None,
                int(review['updated_ms']) if review else 0,
                int(sc['updated_ms']) if isinstance(sc, dict) and sc.get('updated_ms') else 0,
            )
            return {
                'id': brew_id,
                'comment_count': len(comments),
                'comments': comments,
                'sensory_summary': sensory.aggregate_comments(comments),
                'share_card': sc,
                'ver': ver,
                '_versions': store.current_versions(db, space_id=space_id),
            }

        def do_POST(self):
            p = urlsplit(self.path).path
            if p.startswith('/api/') or p.startswith('/s/'):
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

    return _PooledHTTPServer(address, Handler)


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
    latte_coach = latte_art.LatteCoach(
        None,
        api_key=os.environ.get("OPENAI_API_KEY", ""),
        gemini_api_key=gemini_key,
        model=comment_model,
    )
    make_server(("127.0.0.1", int(os.environ.get("BOOKOO_PORT", "8920"))), str(db_path),
                os.environ["BOOKOO_TOKEN"], os.environ.get("BOOKOO_DEVICE_ID", "bookoo-s3-01"),
                os.environ.get('BOOKOO_NOTEBOOK_TOKEN'), public_notebook=True,
                reviewer=reviewer, bean_analyzer=bean_analyzer,
                bean_illustrator=bean_illustrator, comment_coach=comment_coach,
                latte_coach=latte_coach,
                email_auth_enabled=(os.environ.get("BOOKOO_EMAIL_AUTH") == "1")).serve_forever()
