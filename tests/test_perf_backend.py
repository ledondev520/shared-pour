"""Tests for backend performance, Shared Contract routes, caching, media thumbnails, and AI coalescing."""
import base64
from contextlib import closing
import gzip
import hashlib
import http.client
import io
import json
import random
import sqlite3
import tempfile
import threading
import time
import unittest
from pathlib import Path

from server import beans, notebook
from server.ai_review import Reviewer
from server.collector import Store, make_server
from test_collector import frame


def _wframe(timer_ms: int, weight_cg: int, flow_cgps: int = 120) -> str:
    b = bytearray.fromhex(frame(0x0B))
    b[2:5] = timer_ms.to_bytes(3, "big")
    b[6] = ord("-" if weight_cg < 0 else "+")
    b[7:10] = abs(weight_cg).to_bytes(3, "big")
    b[10] = ord("+")
    b[11:13] = abs(flow_cgps).to_bytes(2, "big")
    b[-1] = 0
    for x in b[:-1]:
        b[-1] ^= x
    return b.hex()


class BackendPerfTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.path = str(Path(self.tmp.name) / "perf.sqlite3")
        self.store = Store(self.path)
        self.seq = 0

    def tearDown(self):
        self.store.close()
        self.tmp.cleanup()

    def seed_brew(self, base_u: int = 0, boot: str = "boot-1"):
        for t, w, u in [
            (0, 0, base_u),
            (1000, 600, base_u + 1000),
            (20000, 24000, base_u + 20000),
            (20000, 24000, base_u + 22000),
        ]:
            self.seq += 1
            self.store.save({
                "device_id": "bookoo-s3-01",
                "boot_id": boot,
                "scale_address": "aa:bb:cc:dd:ee:ff",
                "dropped": 0,
                "samples": [{
                    "seq": self.seq,
                    "uptime_ms": u,
                    "unix_ms": 1796520000000 + u,
                    "characteristic": "ff11",
                    "raw": _wframe(t, w),
                }],
            }, "bookoo-s3-01")

    def _start(self, public_notebook=True, notebook_token=None, reviewer=None):
        srv = make_server(
            ("127.0.0.1", 0), self.path, "a" * 48, "bookoo-s3-01",
            notebook_token=notebook_token, public_notebook=public_notebook,
            reviewer=reviewer,
        )
        t = threading.Thread(target=srv.serve_forever, daemon=True)
        t.start()
        return srv, t

    def _req(self, srv, method, path, body=None, headers=None):
        c = http.client.HTTPConnection(*srv.server_address, timeout=5)
        hdrs = {"X-Notebook": "1"}
        if body is not None:
            hdrs["Content-Type"] = "application/json"
        if headers:
            hdrs.update(headers)
        raw_body = None if body is None else json.dumps(body)
        c.request(method, path, raw_body, hdrs)
        r = c.getresponse()
        data = r.read()
        out = (r.status, dict(r.getheaders()), data)
        c.close()
        return out

    def test_inline_css_csp_hash_shell_head_gzip_and_keepalive(self):
        self.seed_brew(0, "b1")
        srv, th = self._start(public_notebook=False, notebook_token="n" * 48)
        try:
            # Private mode: /?shell=1 must return 401 without auth cookie, and private, no-store when authorized.
            st, _, _ = self._req(srv, "GET", "/?shell=1")
            self.assertEqual(st, 401)
            code, hdrs, _ = self._req(srv, "POST", "/api/login", {"key": "n" * 48})
            self.assertEqual(code, 200)
            cookie = hdrs["Set-Cookie"].split(";")[0]

            st, hdrs, raw = self._req(srv, "GET", "/?shell=1", headers={"Cookie": cookie})
            self.assertEqual(st, 200)
            html = raw.decode("utf-8")
            self.assertIn('<div id="app">', html)
            self.assertIn('<script id="boot-data" type="application/json">{}</script>', html)
            self.assertEqual(hdrs["Cache-Control"], "private, no-store")

            # Private mode media must use private Cache-Control (never public).
            tiny_png = (
                b"\x89PNG\r\n\x1a\n\x00\x00\x00\rIHDR\x00\x00\x00\x01\x00\x00\x00\x01"
                b"\x08\x02\x00\x00\x00\x90wS\xde\x00\x00\x00\x0cIDATx\x9cc\xf8\xcf\xc0"
                b"\x00\x00\x03\x01\x01\x00\x18\xdd\x8d\xb0\x00\x00\x00\x00IEND\xaeB`\x82"
            )
            tiny_url = "data:image/png;base64," + base64.b64encode(tiny_png).decode("ascii")
            bc, _, braw = self._req(srv, "POST", "/api/beans", {"name": "私密豆", "image_data": tiny_url, "analyze": False}, headers={"Cookie": cookie})
            self.assertEqual(bc, 200)
            bobj = json.loads(braw)
            mc, mhdrs, _ = self._req(srv, "GET", bobj["image_url"].lstrip("."), headers={"Cookie": cookie})
            self.assertEqual(mc, 200)
            self.assertTrue(mhdrs["Cache-Control"].startswith("private,"))

            # Verify inline <style> exact sha256 matches CSP style-src.
            css_inline = html.split("<style>", 1)[1].split("</style>", 1)[0]
            expected_hash = "'sha256-" + base64.b64encode(hashlib.sha256(css_inline.encode("utf-8")).digest()).decode("ascii") + "'"
            self.assertIn(expected_hash, hdrs["Content-Security-Policy"])

            # Pre-gzipped responses when Accept-Encoding: gzip is sent + HEAD returns accurate length with empty body.
            st_gz, hdrs_gz, body_gz = self._req(srv, "GET", "/bundle.js", headers={"Accept-Encoding": "gzip"})
            self.assertEqual(st_gz, 200)
            self.assertEqual(hdrs_gz.get("Content-Encoding"), "gzip")
            self.assertIn("Accept-Encoding", hdrs_gz.get("Vary", ""))
            decompressed = gzip.decompress(body_gz)
            self.assertIn(b"bootstrapLoad", decompressed)
            self.assertLess(decompressed.index(b"BOOT_CACHE_KEY"), decompressed.index(b"bootstrapLoad"))

            # /sw.js serves with __ASSET_VER__ substituted, no-cache, strong ETag & 304.
            st_sw, hdrs_sw, body_sw = self._req(srv, "GET", "/sw.js")
            self.assertEqual(st_sw, 200)
            self.assertIn("application/javascript", hdrs_sw["Content-Type"])
            self.assertEqual(hdrs_sw["Cache-Control"], "no-cache")
            self.assertNotIn(b"__ASSET_VER__", body_sw)
            st_sw304, _, _ = self._req(srv, "GET", "/sw.js", headers={"If-None-Match": hdrs_sw["ETag"]})
            self.assertEqual(st_sw304, 304)

            st_h, hdrs_h, body_h = self._req(srv, "HEAD", "/bundle.js", headers={"Accept-Encoding": "gzip"})
            self.assertEqual((st_h, body_h), (200, b""))
            self.assertEqual(int(hdrs_h["Content-Length"]), len(body_gz))

            # Persistent HTTP/1.1 keep-alive connection handles multiple requests cleanly.
            conn = http.client.HTTPConnection(*srv.server_address, timeout=3)
            for p in ("/healthz", "/api/brews", "/api/status"):
                conn.request("GET", p, headers={"Cookie": cookie, "X-Notebook": "1"})
                r = conn.getresponse()
                r.read()
                self.assertEqual(r.status, 200)
            conn.close()
        finally:
            srv.shutdown()
            srv.server_close()
            th.join()

    def test_sync_delta_long_poll_batch_lite_and_external_sqlite_coherence(self):
        self.seed_brew(0, "b1")
        self.seed_brew(60000, "b2")
        with closing(self.store.connect()) as db:
            bean, _ = beans.create_bean(db, self.path, {"name": "花神", "weight_g": 200, "active": True})
            notebook.annotate(db, 1, {"bean_id": bean["id"], "dose_g": 15})
            notebook.annotate(db, 2, {"bean_id": bean["id"], "dose_g": 15})
        self.store.bump()

        srv, th = self._start(public_notebook=True)
        try:
            cid_hdr = {"Cookie": "bookoo_guest_id=" + "1" * 32}

            # 1) Public /?shell=1 returns ETag "shell-*" & 304; conditional 304 on /api/status, /api/brews, /api/beans, and GET /.
            sh_st, sh_hdrs, sh_raw = self._req(srv, "GET", "/?shell=1", headers=cid_hdr)
            self.assertEqual(sh_st, 200)
            self.assertEqual(sh_hdrs["Cache-Control"], "no-cache")
            self.assertTrue(sh_hdrs["ETag"].startswith('"shell-'))
            self.assertIn('<script id="boot-data" type="application/json">{}</script>', sh_raw.decode("utf-8"))
            sh_304, _, sh_b = self._req(srv, "GET", "/?shell=1", headers=cid_hdr | {"If-None-Match": sh_hdrs["ETag"]})
            self.assertEqual((sh_304, sh_b), (304, b""))

            st, hdrs, raw = self._req(srv, "GET", "/", headers=cid_hdr)
            self.assertEqual(st, 200)
            self.assertEqual(hdrs["Cache-Control"], "private, no-cache")
            st2, _, _ = self._req(srv, "GET", "/", headers=cid_hdr | {"If-None-Match": hdrs["ETag"]})
            self.assertEqual(st2, 304)

            st, shdrs, sraw = self._req(srv, "GET", "/api/status", headers=cid_hdr)
            self.assertEqual(st, 200)
            status_obj = json.loads(sraw)
            st304, _, _ = self._req(srv, "GET", "/api/status", headers=cid_hdr | {"If-None-Match": shdrs["ETag"]})
            self.assertEqual(st304, 304)

            # 2) list_brews ver matches brew_detail ver and batch endpoint omits bean_card.
            _, _, braw = self._req(srv, "GET", "/api/brews", headers=cid_hdr)
            blist = json.loads(braw)
            b2_ver = next(b["ver"] for b in blist if b["id"] == 2)
            st_batch, _, batch_raw = self._req(
                srv, "GET", "/api/brews/batch?ids=2,1,999&compact=1&no_bean_card=1", headers=cid_hdr,
            )
            self.assertEqual(st_batch, 200)
            items = json.loads(batch_raw)["items"]
            self.assertEqual(set(items.keys()), {"1", "2"})
            self.assertEqual(items["2"]["ver"], b2_ver)
            self.assertNotIn("bean_card", items["2"])
            self.assertIn("points_packed", items["2"])

            # 3) /api/sync unchanged returns minimal payload + 304 on ETag.
            bv = status_obj["versions"]["brews"]
            bnv = status_obj["versions"]["beans"]
            sync_url = f"/api/sync?brews_v={bv}&beans_v={bnv}&brew=2&detail_v={b2_ver}&no_bean_card=1"
            st_s, sy_hdrs, sy_raw = self._req(srv, "GET", sync_url, headers=cid_hdr)
            self.assertEqual(st_s, 200)
            sy = json.loads(sy_raw)
            self.assertTrue(sy["unchanged"])
            self.assertNotIn("brews", sy)
            self.assertNotIn("beans", sy)
            self.assertNotIn("detail", sy)
            st_s304, _, _ = self._req(srv, "GET", sync_url, headers=cid_hdr | {"If-None-Match": sy_hdrs["ETag"]})
            self.assertEqual(st_s304, 304)

            # 4) /api/sync?wait=4 wakes up <0.5s when a comment is posted via ?lite=1.
            box = {}
            def _waiter():
                t0 = time.monotonic()
                box["resp"] = self._req(srv, "GET", sync_url + "&wait=4", headers=cid_hdr)
                box["elapsed"] = time.monotonic() - t0

            wt = threading.Thread(target=_waiter, daemon=True)
            wt.start()
            time.sleep(0.08)
            st_c, _, c_raw = self._req(
                srv, "POST", "/api/brews/2/comments?compact=1&lite=1",
                {"author": "Tester", "content": "甜感清晰"}, headers=cid_hdr,
            )
            self.assertEqual(st_c, 200)
            lite_c = json.loads(c_raw)
            self.assertEqual(lite_c["comment_count"], 1)
            self.assertNotIn("points_packed", lite_c)
            self.assertIn("_versions", lite_c)
            self.assertIn("ver", lite_c)

            wt.join(timeout=3)
            self.assertIn("resp", box)
            self.assertLess(box["elapsed"], 1.0)
            w_st, _, w_raw = box["resp"]
            self.assertEqual(w_st, 200)
            w_obj = json.loads(w_raw)
            self.assertFalse(w_obj["unchanged"])
            self.assertIn("brews", w_obj)
            self.assertIn("detail", w_obj)
            self.assertNotIn("beans", w_obj)
            self.assertEqual(w_obj["detail"]["ver"], lite_c["ver"])

            # 5) External SQLite write bypasses Store.bump() yet RAM cache stays 100% coherent.
            with sqlite3.connect(self.path) as ext_db:
                ext_db.execute("UPDATE brews SET notes='external-edit' WHERE id=2")
                ext_db.commit()
            _, _, braw2 = self._req(srv, "GET", "/api/brews", headers=cid_hdr)
            blist2 = json.loads(braw2)
            self.assertEqual(next(b["notes"] for b in blist2 if b["id"] == 2), "external-edit")
        finally:
            srv.shutdown()
            srv.server_close()
            th.join()

    def test_media_stable_version_webp_thumbnails_and_etag(self):
        try:
            from PIL import Image
        except ImportError:
            self.skipTest("Pillow not installed")
        rng = random.Random(7)
        img = Image.frombytes("RGB", (900, 1200), bytes(rng.getrandbits(8) for _ in range(900 * 1200 * 3)))
        buf = io.BytesIO()
        img.save(buf, format="JPEG", quality=88)
        big_jpg_url = "data:image/jpeg;base64," + base64.b64encode(buf.getvalue()).decode("ascii")

        srv, th = self._start(public_notebook=True)
        try:
            code, _, raw = self._req(srv, "POST", "/api/beans", {"name": "沃卡", "image_data": big_jpg_url, "analyze": False})
            self.assertEqual(code, 200)
            b1 = json.loads(raw)
            self.assertIn("?v=", b1["image_url"])
            self.assertIn("?w=320&v=", b1["image_thumb_url"])
            orig_url = b1["image_url"]

            # Editing weight does NOT bust stable image ?v= hash.
            code2, _, raw2 = self._req(srv, "POST", f"/api/beans/{b1['id']}", {"weight_g": 225})
            self.assertEqual(code2, 200)
            b2 = json.loads(raw2)
            self.assertEqual(b2["image_url"], orig_url)
            self.assertIn("_versions", b2)

            # Requesting thumbnail with Accept: image/webp serves resized WebP + strong ETag + 304.
            thumb_path = b1["image_thumb_url"].lstrip(".")
            tcode, thdrs, tbytes = self._req(srv, "GET", thumb_path, headers={"Accept": "image/webp,*/*"})
            self.assertEqual(tcode, 200)
            self.assertEqual(thdrs["Content-Type"], "image/webp")
            self.assertIn("immutable", thdrs["Cache-Control"])
            self.assertIn("Accept", thdrs.get("Vary", ""))
            with Image.open(io.BytesIO(tbytes)) as im:
                self.assertEqual(im.size[0], 320)

            t304, _, _ = self._req(srv, "GET", thumb_path, headers={"Accept": "image/webp", "If-None-Match": thdrs["ETag"]})
            self.assertEqual(t304, 304)
        finally:
            srv.shutdown()
            srv.server_close()
            th.join()

    def test_share_card_coalescing_async_and_parallel_manual_triage(self):
        self.seed_brew(0, "b1")
        with closing(self.store.connect()) as db:
            notebook.add_comment(db, 1, {"author": "A", "content": "花香明显"})

        share_calls = []
        triage_entered = threading.Event()
        caller_entered = threading.Event()
        overlap_ok = []

        def slow_schema_caller(api_key, sys_p, user_p, name, schema, **kwargs):
            share_calls.append(name)
            time.sleep(0.15)
            return {"headline": "花香", "consensus": "干净", "next_pot": "不变", "copy_text": "好喝"}

        def parallel_triage(*args, **kwargs):
            triage_entered.set()
            if caller_entered.wait(timeout=1.0):
                overlap_ok.append(True)
            return {"is_real_brew": True, "p_real": 0.99, "bloom_score": 4, "flow_stability": 5, "finish_cleanliness": 4}

        def parallel_caller(api_key, ctx, model, effort):
            caller_entered.set()
            triage_entered.wait(timeout=1.0)
            return {
                "model": model, "effort": effort, "summary": "很稳", "extraction_tendency": "均衡",
                "diagnosis": ["均匀"], "next_steps": ["保持"],
                "next_recipe": {"focus": "保持", "params": "15g/240g", "steps": ["闷蒸"], "timeline": []},
                "taste_adjustments": {"if_sour_or_weak": "升温", "if_bitter_or_astringent": "降温"},
                "input_tokens": 100, "output_tokens": 50,
            }

        reviewer = Reviewer(None, api_key="sk-test", caller=parallel_caller, triage_caller=parallel_triage)
        reviewer.schema_caller = slow_schema_caller
        srv, th = self._start(public_notebook=True, reviewer=reviewer)
        try:
            # Two concurrent POST /share-card calls coalesce into ONE schema_caller invocation.
            results = []
            def _hit():
                results.append(self._req(srv, "POST", "/api/brews/1/share-card", {}))
            t1 = threading.Thread(target=_hit)
            t2 = threading.Thread(target=_hit)
            t1.start(); t2.start(); t1.join(); t2.join()
            self.assertEqual([r[0] for r in results], [200, 200])
            self.assertEqual(len(share_calls), 1)

            # Subsequent call without force=1 returns cached card immediately without another AI call.
            c3, _, _ = self._req(srv, "POST", "/api/brews/1/share-card", {})
            self.assertEqual((c3, len(share_calls)), (200, 1))

            # ?async=1&force=1 returns 202 pending immediately.
            c_async, _, a_raw = self._req(srv, "POST", "/api/brews/1/share-card?async=1&force=1", {})
            self.assertEqual((c_async, json.loads(a_raw)["status"]), (202, "pending"))
            time.sleep(0.25)
            self.assertEqual(len(share_calls), 2)

            # Manual review (auto=False) runs triage and main review in parallel.
            c_rev, _, _ = self._req(srv, "POST", "/api/brews/1/review", {})
            self.assertEqual(c_rev, 200)
            deadline = time.time() + 3
            while time.time() < deadline:
                _, _, dr = self._req(srv, "GET", "/api/brews/1?compact=1")
                if (json.loads(dr).get("ai_review") or {}).get("status") == "ready":
                    break
                time.sleep(0.05)
            self.assertTrue(overlap_ok)
        finally:
            srv.shutdown()
            srv.server_close()
            th.join()


if __name__ == "__main__":
    unittest.main()
