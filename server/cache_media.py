"""SQLite connection pooling, coherent RAM/ETag/gzip caching, media thumbnails, and HTTPS keep-alive."""
import base64
from collections import OrderedDict
from concurrent.futures import ThreadPoolExecutor
import gzip
import hashlib
import http.client
import io
import json
import logging
import os
from pathlib import Path
import queue
import re
import sqlite3
import ssl
import threading
import time
import urllib.error
import urllib.parse
import urllib.request

ALLOWED_THUMB_WIDTHS = frozenset({240, 320, 420, 640})
MIME_BY_EXT = {"jpg": "image/jpeg", "png": "image/png", "webp": "image/webp"}
COMPRESSIBLE_PREFIXES = ("text/", "application/json", "application/javascript", "image/svg+xml")

AI_EXECUTOR = ThreadPoolExecutor(max_workers=8, thread_name_prefix="bookoo-ai")
_SSL_CTX = ssl.create_default_context()

_CSS_TOKEN_RE = re.compile(
    r'(/\*[\s\S]*?\*/|"(?:\\.|[^"\\])*"|\'(?:\\.|[^\'\\])*\'|url\(\s*[^)]*\s*\))'
)


def minify_css(css_text: str) -> str:
    """Safely strip CSS comments and redundant whitespace without touching strings or url()."""
    parts: list[str] = []
    pos = 0
    for m in _CSS_TOKEN_RE.finditer(css_text):
        chunk = css_text[pos:m.start()]
        if chunk:
            parts.append(_minify_css_chunk(chunk))
        tok = m.group(0)
        if not tok.startswith("/*"):
            parts.append(tok)
        pos = m.end()
    if pos < len(css_text):
        parts.append(_minify_css_chunk(css_text[pos:]))
    return "".join(parts).strip()


def _minify_css_chunk(chunk: str) -> str:
    s = re.sub(r"\s+", " ", chunk)
    s = re.sub(r"\s*([{};,])\s*", r"\1", s)
    s = re.sub(r":\s+", ":", s)
    s = s.replace(";}", "}")
    return s


def csp_sha256(text: str) -> str:
    digest = hashlib.sha256(text.encode("utf-8")).digest()
    return "'sha256-" + base64.b64encode(digest).decode("ascii") + "'"


def is_compressible(mime: str) -> bool:
    base = (mime or "").split(";", 1)[0].strip().lower()
    return any(base.startswith(p) for p in COMPRESSIBLE_PREFIXES)


def gzip_bytes(raw: bytes, level: int = 6) -> bytes:
    return gzip.compress(raw, compresslevel=level, mtime=0)


def make_etag(raw: bytes, prefix: str = "") -> str:
    h = hashlib.sha256(raw).hexdigest()[:16]
    return f'"{prefix}{h}"' if prefix else f'"{h}"'


class _PooledConn:
    """Thin proxy returning a warm sqlite3.Connection back to SQLitePool on close()."""

    __slots__ = ("_pool", "_conn")

    def __init__(self, pool: "SQLitePool", conn: sqlite3.Connection):
        self._pool = pool
        self._conn = conn

    def execute(self, *args, **kwargs):
        return self._conn.execute(*args, **kwargs)

    def executemany(self, *args, **kwargs):
        return self._conn.executemany(*args, **kwargs)

    def executescript(self, *args, **kwargs):
        return self._conn.executescript(*args, **kwargs)

    def cursor(self, *args, **kwargs):
        return self._conn.cursor(*args, **kwargs)

    def commit(self):
        return self._conn.commit()

    def rollback(self):
        return self._conn.rollback()

    @property
    def in_transaction(self):
        return self._conn.in_transaction

    @property
    def row_factory(self):
        return self._conn.row_factory

    @row_factory.setter
    def row_factory(self, val):
        self._conn.row_factory = val

    def __enter__(self):
        return self._conn.__enter__()

    def __exit__(self, exc_type, exc_val, exc_tb):
        return self._conn.__exit__(exc_type, exc_val, exc_tb)

    def close(self):
        conn = self._conn
        if conn is not None:
            self._conn = None
            self._pool.release(conn)


class SQLitePool:
    """Bounded warm SQLite connection pool with WAL/stat coherence and long-poll wakeup bus."""

    def __init__(self, path: str, maxsize: int = 6, max_waiters: int = 12):
        self.path = str(path)
        self._wal_path = self.path + "-wal"
        self._pool: queue.LifoQueue[sqlite3.Connection] = queue.LifoQueue(maxsize=maxsize)
        self._closed = False
        self._lock = threading.Lock()
        self._gen = 0
        self._cond = threading.Condition(self._lock)
        self._wait_sem = threading.Semaphore(max_waiters)

    def _new_conn(self) -> sqlite3.Connection:
        db = sqlite3.connect(self.path, timeout=10, check_same_thread=False)
        db.row_factory = sqlite3.Row
        db.execute("PRAGMA synchronous=NORMAL")
        db.execute("PRAGMA busy_timeout=10000")
        db.execute("PRAGMA cache_size=-4000")
        db.execute("PRAGMA temp_store=MEMORY")
        db.execute("PRAGMA mmap_size=33554432")
        db.execute("PRAGMA journal_size_limit=67108864")
        return db

    def acquire(self) -> _PooledConn:
        if not self._closed:
            try:
                conn = self._pool.get_nowait()
                conn.row_factory = sqlite3.Row
                return _PooledConn(self, conn)
            except queue.Empty:
                pass
        return _PooledConn(self, self._new_conn())

    def release(self, conn: sqlite3.Connection) -> None:
        try:
            if conn.in_transaction:
                conn.rollback()
        except sqlite3.Error:
            try:
                conn.close()
            except sqlite3.Error:
                pass
            return
        if self._closed:
            try:
                conn.close()
            except sqlite3.Error:
                pass
            return
        try:
            self._pool.put_nowait(conn)
        except queue.Full:
            try:
                conn.close()
            except sqlite3.Error:
                pass

    def close_all(self) -> None:
        self._closed = True
        with self._cond:
            self._cond.notify_all()
        while True:
            try:
                conn = self._pool.get_nowait()
            except queue.Empty:
                break
            try:
                conn.close()
            except sqlite3.Error:
                pass

    def bump(self) -> int:
        with self._cond:
            self._gen += 1
            gen = self._gen
            self._cond.notify_all()
            return gen

    def stamp(self) -> tuple[int, int, int, int, int]:
        try:
            st = os.stat(self.path)
            db_m, db_s = st.st_mtime_ns, st.st_size
        except OSError:
            db_m, db_s = 0, 0
        try:
            wst = os.stat(self._wal_path)
            w_m, w_s = wst.st_mtime_ns, wst.st_size
        except OSError:
            w_m, w_s = 0, 0
        return (self._gen, db_m, db_s, w_m, w_s)

    def wait_for_change(self, prev_gen: int, timeout_s: float) -> bool:
        """Wait up to timeout_s for an in-process write bump; degrades cleanly under concurrency cap."""
        if timeout_s <= 0 or self._closed:
            return False
        if not self._wait_sem.acquire(blocking=False):
            return False
        try:
            deadline = time.monotonic() + min(float(timeout_s), 12.0)
            with self._cond:
                while not self._closed and self._gen == prev_gen:
                    rem = deadline - time.monotonic()
                    if rem <= 0:
                        return False
                    self._cond.wait(timeout=rem)
                return self._gen != prev_gen
        finally:
            self._wait_sem.release()


class ByteLRU:
    """Thread-safe byte-bounded and entry-bounded LRU cache."""

    def __init__(self, max_entries: int = 64, max_bytes: int = 8 * 1024 * 1024):
        self._max_entries = max_entries
        self._max_bytes = max_bytes
        self._total = 0
        self._data: OrderedDict = OrderedDict()
        self._lock = threading.Lock()

    def get(self, key):
        with self._lock:
            item = self._data.get(key)
            if item is None:
                return None
            self._data.move_to_end(key)
            return item[0]

    def put(self, key, value, size_bytes: int) -> None:
        if size_bytes > self._max_bytes:
            return
        with self._lock:
            old = self._data.pop(key, None)
            if old is not None:
                self._total -= old[1]
            self._data[key] = (value, size_bytes)
            self._total += size_bytes
            while len(self._data) > self._max_entries or self._total > self._max_bytes:
                _, evicted = self._data.popitem(last=False)
                self._total -= evicted[1]

    def clear(self) -> None:
        with self._lock:
            self._data.clear()
            self._total = 0


class MediaCache:
    """Content-versioned media cache with allowlisted WebP/JPEG thumbnails and 24MB RAM LRU."""

    def __init__(self, max_bytes: int = 24 * 1024 * 1024):
        self._ram = ByteLRU(max_entries=160, max_bytes=max_bytes)
        self._ver_lock = threading.Lock()
        self._ver_map: dict[str, tuple[int, int, str]] = {}

    def file_version(self, path: Path) -> str:
        """Stable 8-hex content version cached by (path, mtime_ns, size)."""
        try:
            st = path.stat()
        except OSError:
            return ""
        key = str(path)
        with self._ver_lock:
            hit = self._ver_map.get(key)
            if hit and hit[0] == st.st_mtime_ns and hit[1] == st.st_size:
                return hit[2]
        try:
            h = hashlib.sha256(path.read_bytes()).hexdigest()[:8]
        except OSError:
            return ""
        with self._ver_lock:
            if len(self._ver_map) > 512:
                self._ver_map.clear()
            self._ver_map[key] = (st.st_mtime_ns, st.st_size, h)
        return h

    def invalidate_file(self, path: Path) -> None:
        key = str(path)
        with self._ver_lock:
            self._ver_map.pop(key, None)
        cache_dir = path.parent / ".cache"
        if cache_dir.is_dir():
            prefix = path.stem + "-w"
            for child in cache_dir.iterdir():
                if child.name.startswith(prefix):
                    child.unlink(missing_ok=True)
        self._ram.clear()

    def read_variant(
        self,
        path: Path,
        orig_ext: str,
        width: int | None = None,
        want_webp: bool = False,
        negotiated_accept: bool = False,
    ) -> tuple[bytes, str, str, bool]:
        """Return (bytes, mime, etag, vary_accept) from RAM LRU, disk .cache/, or Pillow."""
        if not path.is_file():
            raise LookupError("media not found")
        st = path.stat()
        w = width if width in ALLOWED_THUMB_WIDTHS else None
        # Preserve tiny fixtures (<20KB) & already-WebP full-res without unnecessary transcoding.
        need_transcode = bool(w) or (want_webp and orig_ext != "webp" and st.st_size > 20_000)
        target_ext = "webp" if (need_transcode and want_webp) else ("jpg" if (need_transcode and orig_ext != "webp") else orig_ext)
        vary_accept = bool(negotiated_accept and (w is not None or (orig_ext != "webp" and st.st_size > 20_000)))
        ram_key = (str(path), st.st_mtime_ns, st.st_size, w or 0, target_ext)
        hit = self._ram.get(ram_key)
        if hit is not None:
            return hit[0], hit[1], hit[2], vary_accept

        if not need_transcode:
            data = path.read_bytes()
            mime = MIME_BY_EXT[orig_ext]
            etag = make_etag(data)
            self._ram.put(ram_key, (data, mime, etag), len(data))
            return data, mime, etag, vary_accept

        cache_dir = path.parent / ".cache"
        cache_file = cache_dir / f"{path.stem}-w{w or 0}.{target_ext}"
        try:
            if cache_file.is_file() and cache_file.stat().st_mtime_ns >= st.st_mtime_ns:
                data = cache_file.read_bytes()
                mime = MIME_BY_EXT[target_ext]
                etag = make_etag(data)
                self._ram.put(ram_key, (data, mime, etag), len(data))
                return data, mime, etag, vary_accept
        except OSError:
            pass

        raw = path.read_bytes()
        data, out_ext = _render_variant(raw, orig_ext, target_ext, w)
        if out_ext == target_ext and data is not raw:
            try:
                cache_dir.mkdir(parents=True, exist_ok=True)
                tmp = cache_dir / f".{cache_file.name}.{os.getpid()}.{threading.get_ident()}.tmp"
                tmp.write_bytes(data)
                os.replace(tmp, cache_file)
            except OSError:
                pass
        mime = MIME_BY_EXT[out_ext]
        etag = make_etag(data)
        self._ram.put(ram_key, (data, mime, etag), len(data))
        return data, mime, etag, vary_accept


def _render_variant(raw: bytes, orig_ext: str, target_ext: str, width: int | None) -> tuple[bytes, str]:
    try:
        from PIL import Image, ImageOps
        with Image.open(io.BytesIO(raw)) as img:
            img = ImageOps.exif_transpose(img)
            iw, ih = img.size
            if width and iw > width:
                new_h = max(1, round(ih * (width / float(iw))))
                img = img.resize((width, new_h), Image.Resampling.LANCZOS)
            elif width is None and max(iw, ih) > 1024:
                scale = 1024.0 / float(max(iw, ih))
                img = img.resize((max(1, round(iw * scale)), max(1, round(ih * scale))), Image.Resampling.LANCZOS)
            buf = io.BytesIO()
            if target_ext == "webp":
                if img.mode not in ("RGB", "RGBA"):
                    img = img.convert("RGB")
                img.save(buf, format="WEBP", quality=80, method=4)
            else:
                if img.mode in ("RGBA", "LA", "P"):
                    bg = Image.new("RGB", img.size, (245, 242, 234))
                    rgba = img.convert("RGBA")
                    bg.paste(rgba, mask=rgba.split()[-1])
                    img = bg
                elif img.mode != "RGB":
                    img = img.convert("RGB")
                img.save(buf, format="JPEG", quality=82, optimize=True, progressive=True)
            out = buf.getvalue()
            if out and (width is not None or len(out) < len(raw)):
                return out, target_ext
    except Exception:
        pass
    return raw, orig_ext


class HTTPSPool:
    """Thread-safe keep-alive HTTPSConnection pool for OpenAI & Gemini API calls."""

    def __init__(self, max_per_host: int = 4, idle_ttl_s: float = 45.0):
        self._max_per_host = max_per_host
        self._idle_ttl_s = idle_ttl_s
        self._lock = threading.Lock()
        self._hosts: dict[tuple[str, int], list[tuple[http.client.HTTPSConnection, float]]] = {}

    def _checkout(self, host: str, port: int, timeout: float) -> tuple[http.client.HTTPSConnection, bool]:
        now = time.monotonic()
        with self._lock:
            bucket = self._hosts.get((host, port))
            while bucket:
                conn, ts = bucket.pop()
                if now - ts <= self._idle_ttl_s and conn.sock is not None:
                    conn.timeout = timeout
                    try:
                        conn.sock.settimeout(timeout)
                        return conn, True
                    except OSError:
                        pass
                try:
                    conn.close()
                except Exception:
                    pass
        return http.client.HTTPSConnection(host, port, timeout=timeout, context=_SSL_CTX), False

    def _checkin(self, host: str, port: int, conn: http.client.HTTPSConnection) -> None:
        now = time.monotonic()
        with self._lock:
            bucket = self._hosts.setdefault((host, port), [])
            if len(bucket) < self._max_per_host:
                bucket.append((conn, now))
                return
        try:
            conn.close()
        except Exception:
            pass

    def post(self, url: str, body: bytes, headers: dict[str, str], timeout: float = 90.0) -> bytes:
        parsed = urllib.parse.urlsplit(url)
        if parsed.scheme != "https":
            req = urllib.request.Request(url, data=body, headers=headers, method="POST")
            with urllib.request.urlopen(req, timeout=timeout) as resp:
                return resp.read()
        host = parsed.hostname or ""
        port = parsed.port or 443
        target = parsed.path or "/"
        if parsed.query:
            target = f"{target}?{parsed.query}"
        req_headers = dict(headers)
        req_headers.setdefault("Connection", "keep-alive")
        req_headers["Content-Length"] = str(len(body))
        for attempt in range(2):
            conn, reused = self._checkout(host, port, timeout)
            try:
                conn.request("POST", target, body=body, headers=req_headers)
                resp = conn.getresponse()
                data = resp.read()
                status = resp.status
                close_hdr = (resp.getheader("Connection") or "").lower() == "close"
                if close_hdr:
                    conn.close()
                else:
                    self._checkin(host, port, conn)
                if status >= 400:
                    raise urllib.error.HTTPError(url, status, resp.reason, resp.headers, io.BytesIO(data))
                return data
            except urllib.error.HTTPError:
                raise
            except (http.client.HTTPException, OSError):
                try:
                    conn.close()
                except Exception:
                    pass
                if reused and attempt == 0:
                    continue
                raise
        raise RuntimeError("HTTPS request exhausted retries")


DEFAULT_HTTPS_POOL = HTTPSPool()


def https_post(url: str, body: bytes, headers: dict[str, str], timeout: float = 90.0) -> bytes:
    return DEFAULT_HTTPS_POOL.post(url, body, headers, timeout=timeout)


def https_post_json(url: str, payload: dict, headers: dict[str, str], timeout: float = 90.0, ensure_ascii: bool = True) -> dict:
    raw = json.dumps(payload, ensure_ascii=ensure_ascii).encode("utf-8")
    data = DEFAULT_HTTPS_POOL.post(url, raw, headers, timeout=timeout)
    return json.loads(data.decode("utf-8"))


DEFAULT_MEDIA_CACHE = MediaCache()

_LINK_CSS_RE = re.compile(r'<link\b[^>]*(?:rel="stylesheet"[^>]*href="style\.css(?:\?v=[^"]*)?"|href="style\.css(?:\?v=[^"]*)?"[^>]*rel="stylesheet")[^>]*>')
_LINK_ICON_RE = re.compile(r'<link\b[^>]*(?:rel="icon"[^>]*href="favicon\.svg(?:\?v=[^"]*)?"|href="favicon\.svg(?:\?v=[^"]*)?"[^>]*rel="icon")[^>]*>')


def load_static_bundle(web_dir: Path) -> dict:
    """Load, hash, safely CSS-minify, inline HTML shell, and pre-gzip all web assets once at startup."""
    def _read(name: str) -> bytes:
        p = web_dir / name
        return p.read_bytes() if p.is_file() else b""

    perf_js = _read("perf_cache.js")
    viz_js = _read("coach_viz.js")
    barista_js = _read("barista_ux.js")
    sensory_js = _read("sensory_ui.js")
    beans_js = _read("beans.js")
    latte_guide_js = _read("latte_guide.js")
    latte_js = _read("latte.js")
    ble_js = _read("ble_scale.js")
    timer_js = _read("brew_timer.js")
    space_js = _read("space_ui.js")
    app_js = _read("app.js")
    poster_js = _read("share_poster.js")
    pinyin_js = _read("pinyin_slug.js")
    raw_css = _read("style.css")
    raw_html = _read("index.html")
    raw_sw = _read("sw.js")
    fav = _read("favicon.svg")

    bundle_js = b"\n;\n".join(part for part in (perf_js, viz_js, barista_js, sensory_js, beans_js, latte_guide_js, latte_js, ble_js, timer_js, space_js, app_js) if part)
    h = hashlib.sha256()
    for blob in (perf_js, viz_js, barista_js, sensory_js, beans_js, latte_guide_js, latte_js, ble_js, timer_js, space_js, app_js, poster_js, pinyin_js, raw_css, raw_html, raw_sw, fav):
        h.update(blob)
    ver = h.hexdigest()[:10]

    min_css_text = minify_css(raw_css.decode("utf-8"))
    min_css_bytes = min_css_text.encode("utf-8")
    style_csp = csp_sha256(min_css_text)

    html = raw_html.decode("utf-8").replace("__ASSET_VER__", ver)
    for attr_name in ("bundle.js", "app.js", "barista_ux.js", "sensory_ui.js", "beans.js", "latte_guide.js", "latte.js", "ble_scale.js", "brew_timer.js", "space_ui.js", "coach_viz.js", "perf_cache.js", "share_poster.js", "pinyin_slug.js"):
        html = html.replace(f'src="{attr_name}"', f'src="{attr_name}?v={ver}"')
        html = html.replace(f'data-poster-src="{attr_name}"', f'data-poster-src="{attr_name}?v={ver}"')
        html = html.replace(f'data-pinyin-src="{attr_name}"', f'data-pinyin-src="{attr_name}?v={ver}"')
    html = _LINK_CSS_RE.sub(lambda _: f"<style>{min_css_text}</style>", html, count=1)
    if fav:
        fav_uri = "data:image/svg+xml," + urllib.parse.quote(fav.decode("utf-8").strip(), safe="")
        html = _LINK_ICON_RE.sub(lambda _: f'<link rel="icon" type="image/svg+xml" href="{fav_uri}">', html, count=1)

    auth_html = html.replace('<div id="app" hidden>', '<div id="app">', 1)
    if "</body>" in auth_html:
        auth_prefix, auth_suffix = auth_html.split("</body>", 1)
        auth_suffix = "</body>" + auth_suffix
    else:
        auth_prefix, auth_suffix = auth_html, ""

    shell_raw = (auth_prefix + '<script id="boot-data" type="application/json">{}</script>\n' + auth_suffix).encode("utf-8")
    shell_gz = gzip_bytes(shell_raw, level=9)

    def _entry(data: bytes, mime: str, immutable: bool):
        gz = gzip_bytes(data, level=9) if (len(data) >= 512 and is_compressible(mime)) else None
        return (data, gz, mime, immutable)

    assets: dict[str, tuple[bytes, bytes | None, str, bool]] = {
        "/": _entry(html.encode("utf-8"), "text/html; charset=utf-8", False),
        "/bundle.js": _entry(bundle_js, "application/javascript; charset=utf-8", True),
        "/app.js": _entry(app_js, "application/javascript; charset=utf-8", True),
        "/style.css": _entry(min_css_bytes, "text/css; charset=utf-8", True),
    }
    if perf_js:
        assets["/perf_cache.js"] = _entry(perf_js, "application/javascript; charset=utf-8", True)
    if barista_js:
        assets["/barista_ux.js"] = _entry(barista_js, "application/javascript; charset=utf-8", True)
    if sensory_js:
        assets["/sensory_ui.js"] = _entry(sensory_js, "application/javascript; charset=utf-8", True)
    if beans_js:
        assets["/beans.js"] = _entry(beans_js, "application/javascript; charset=utf-8", True)
    if latte_guide_js:
        assets["/latte_guide.js"] = _entry(latte_guide_js, "application/javascript; charset=utf-8", True)
    if latte_js:
        assets["/latte.js"] = _entry(latte_js, "application/javascript; charset=utf-8", True)
    if ble_js:
        assets["/ble_scale.js"] = _entry(ble_js, "application/javascript; charset=utf-8", True)
    if timer_js:
        assets["/brew_timer.js"] = _entry(timer_js, "application/javascript; charset=utf-8", True)
    if space_js:
        assets["/space_ui.js"] = _entry(space_js, "application/javascript; charset=utf-8", True)
    if viz_js:
        assets["/coach_viz.js"] = _entry(viz_js, "application/javascript; charset=utf-8", True)
    if poster_js:
        assets["/share_poster.js"] = _entry(poster_js, "application/javascript; charset=utf-8", True)
    if pinyin_js:
        assets["/pinyin_slug.js"] = _entry(pinyin_js, "application/javascript; charset=utf-8", True)
    if fav:
        assets["/favicon.svg"] = _entry(fav, "image/svg+xml", True)
    if raw_sw:
        sw_bytes = raw_sw.decode("utf-8").replace("__ASSET_VER__", ver).encode("utf-8")
        assets["/sw.js"] = _entry(sw_bytes, "application/javascript; charset=utf-8", False)

    return {
        "assets": assets,
        "ver": ver,
        "style_csp": style_csp,
        "auth_prefix": auth_prefix,
        "auth_suffix": auth_suffix,
        "shell_raw": shell_raw,
        "shell_gz": shell_gz,
        "shell_etag": f'"shell-{ver}"',
    }


class CoalescedJobs:
    """Coalesce concurrent background/foreground AI jobs per key with dirty re-run semantics."""

    def __init__(self):
        self._mu = threading.Lock()
        self._jobs: dict = {}

    def is_running(self, key) -> bool:
        with self._mu:
            return key in self._jobs

    def schedule(self, key, fn, on_error=None, mark_dirty: bool = True) -> tuple[bool, threading.Event, dict]:
        with self._mu:
            cur = self._jobs.get(key)
            if cur is not None:
                if mark_dirty:
                    cur["dirty"] = True
                return False, cur["event"], cur
            state = {"event": threading.Event(), "dirty": False, "result": None, "error": None}
            self._jobs[key] = state

        def _worker():
            while True:
                res, err = None, None
                try:
                    res = fn()
                except Exception as exc:
                    err = exc
                    if on_error is not None:
                        try:
                            on_error(exc)
                        except Exception:
                            logging.exception("coalesced job error hook failed for %r", key)
                with self._mu:
                    state["result"] = res
                    state["error"] = err
                    if state["dirty"]:
                        state["dirty"] = False
                        continue
                    state["event"].set()
                    self._jobs.pop(key, None)
                    return

        AI_EXECUTOR.submit(_worker)
        return True, state["event"], state

    def await_or_run(self, key, fn, on_error=None, mark_dirty: bool = False):
        _, ev, state = self.schedule(key, fn, on_error=on_error, mark_dirty=mark_dirty)
        if not ev.wait(timeout=60):
            raise RuntimeError("AI 请求超时，请稍后重试")
        if state["error"] is not None:
            raise state["error"]
        return state["result"]


class CoherentCache:
    """Stamp-validated RAM cache for hot read-only DB projections and encoded JSON responses."""

    def __init__(self, pool: SQLitePool):
        self._pool = pool
        self._lock = threading.Lock()
        self._stamp: tuple | None = None
        self._data: dict[str, tuple[float, object]] = {}
        self._encoded = ByteLRU(max_entries=64, max_bytes=6 * 1024 * 1024)

    def _sync_stamp_locked(self, stamp: tuple) -> None:
        if self._stamp != stamp:
            self._stamp = stamp
            self._data.clear()
            self._encoded.clear()

    def get_obj(self, key: str, max_age_s: float | None = None):
        stamp = self._pool.stamp()
        now = time.monotonic()
        with self._lock:
            self._sync_stamp_locked(stamp)
            hit = self._data.get(key)
            if hit is None:
                return None
            if max_age_s is not None and now - hit[0] > max_age_s:
                return None
            return hit[1]

    def set_obj(self, key: str, val, stamp: tuple) -> None:
        now = time.monotonic()
        with self._lock:
            self._sync_stamp_locked(stamp)
            self._data[key] = (now, val)

    def get_encoded(self, key):
        stamp = self._pool.stamp()
        with self._lock:
            self._sync_stamp_locked(stamp)
        return self._encoded.get((stamp, key))

    def set_encoded(self, key, stamp: tuple, raw: bytes, gz: bytes | None, etag: str) -> None:
        with self._lock:
            self._sync_stamp_locked(stamp)
        self._encoded.put((stamp, key), (raw, gz, etag), len(raw) + (len(gz) if gz else 0) + 64)

