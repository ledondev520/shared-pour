import base64
import http.client
import json
import tempfile
import threading
import time
import unittest
from pathlib import Path

from server.beans import BeanAnalyzer, decode_image_data
from server.collector import make_server
from test_collector import frame

TINY_PNG = (
    b"\x89PNG\r\n\x1a\n\x00\x00\x00\rIHDR\x00\x00\x00\x01\x00\x00\x00\x01"
    b"\x08\x02\x00\x00\x00\x90wS\xde\x00\x00\x00\x0cIDATx\x9cc\xf8\xcf\xc0"
    b"\x00\x00\x03\x01\x01\x00\x18\xdd\x8d\xb0\x00\x00\x00\x00IEND\xaeB`\x82"
)
TINY_PNG_DATA_URL = "data:image/png;base64," + base64.b64encode(TINY_PNG).decode("ascii")


class BeanLibraryTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.path = str(Path(self.tmp.name) / "beans.sqlite3")
        self.seq = 0

    def tearDown(self):
        self.tmp.cleanup()

    def make_sample(self, timer, weight, uptime):
        b = bytearray.fromhex(frame(0x0B))
        b[2:5] = timer.to_bytes(3, "big")
        b[6] = ord("-" if weight < 0 else "+")
        b[7:10] = abs(weight).to_bytes(3, "big")
        b[-1] = 0
        for x in b[:-1]:
            b[-1] ^= x
        p = {
            "device_id": "bookoo-s3-01",
            "boot_id": "boot",
            "scale_address": "aa:bb:cc:dd:ee:ff",
            "dropped": 0,
            "samples": [{
                "seq": self.seq,
                "uptime_ms": uptime,
                "unix_ms": 1796520000000 + uptime,
                "characteristic": "ff11",
                "raw": b.hex(),
            }],
        }
        self.seq += 1
        return p

    def test_inventory_follows_visible_brews_and_updates_all_bean_views(self):
        from contextlib import closing
        from server import ai_review, beans, notebook
        from server.store import Store

        store = Store(self.path)
        self.addCleanup(store.close)
        with closing(store.connect()) as db:
            bean, _ = beans.create_bean(db, self.path, {"name": "测试豆", "weight_g": 100})
            for idx, (ms, water, dose) in enumerate([
                    (14999, 300, 20), (5200, 450, 5.2), (18000, 0, 15),
                    (18000, None, 12), (15000, 1, 20.4), (20000, 300, None)], 1):
                db.execute("INSERT INTO brews(id,device_id,started_ms,last_received_ms,duration_ms,"
                           "final_cg,dose_g,bean_id) VALUES (?,'scale',0,0,?,?,?,?)",
                           (idx, ms, water, dose, bean["id"]))
            db.commit()
            visible = [b for b in notebook.list_brews(db) if not b["practice"]]
            self.assertEqual([b["id"] for b in visible], [6, 5])
            for result in (beans.get_bean(db, bean["id"]), beans.get_active_bean(db), beans.list_beans(db)[0]):
                self.assertEqual((result["brew_count"], result["used_g"], result["remaining_g"]), (2, 20.4, 79.6))
            self.assertEqual(ai_review.build_prompt_payload(db, 5)["current_brew"]["bean_card"]["remaining_g"], 79.6)
            self.assertEqual(db.execute("SELECT count(*) FROM brews").fetchone()[0], 6)

    def test_image_validation_rejects_bad_magic(self):
        raw, ext = decode_image_data(TINY_PNG_DATA_URL)
        self.assertEqual((raw, ext), (TINY_PNG, "png"))
        bad = "data:image/png;base64," + base64.b64encode(b"not a real png file at all 1234567890").decode()
        with self.assertRaises(ValueError):
            decode_image_data(bad)

    def test_optimize_image_bytes_shrinks_large_images_and_preserves_tiny(self):
        from server.beans import optimize_image_bytes
        self.assertEqual(optimize_image_bytes(TINY_PNG, "png", target_ext="webp"), (TINY_PNG, "png"))
        try:
            import io
            import random
            from PIL import Image
        except ImportError:
            self.skipTest("Pillow not installed")
        rng = random.Random(42)
        img = Image.frombytes("RGB", (1200, 1200), bytes(rng.getrandbits(8) for _ in range(1200 * 1200 * 3)))
        buf = io.BytesIO()
        img.save(buf, format="PNG")
        big_png = buf.getvalue()
        self.assertGreater(len(big_png), 40_000)
        out, out_ext = optimize_image_bytes(big_png, "png", target_ext="webp", max_side=1024, quality=82)
        self.assertEqual(out_ext, "webp")
        self.assertLess(len(out), len(big_png))
        with Image.open(io.BytesIO(out)) as check:
            self.assertLessEqual(max(check.size), 1024)

    def test_photo_bean_upload_vision_analysis_and_auto_link_to_new_brew(self):
        seen = []

        def fake_vision(api_key, bean, image_bytes=None, image_mime=None, model="", effort=""):
            seen.append((bool(image_bytes), image_mime))
            return {
                "name": "埃塞 · 沃卡水洗",
                "roaster": "明谦",
                "origin": "埃塞俄比亚 耶加雪菲",
                "variety": "原生种",
                "process": "水洗",
                "roast_level": "浅烘",
                "roast_date": "2026-12-01",
                "flavor_notes": "白花 · 柠檬 · 蜂蜜",
                "weight_g": 200,
                "recipe": {
                    "dose_g": 15,
                    "water_g": 240,
                    "ratio": "1 : 16",
                    "temp_c": "93°C",
                    "grind": "中细偏细（白砂糖粒度）",
                    "target_time": "2:15 - 2:30",
                    "steps": [
                        "0:00 闷蒸至 38g，停顿 35 秒排尽废气",
                        "0:35 第二段 4g/s 绕圈注至 145g",
                        "1:15 第三段中心小水至 240g，目标 2:25 收尾",
                    ],
                    "tip": "浅烘水洗注意保持 93°C 水温，避免后段降温发尖酸。",
                },
            }

        analyzer = BeanAnalyzer(None, api_key="sk-test-key", caller=fake_vision)
        server = make_server(("127.0.0.1", 0), self.path, "a" * 48, "bookoo-s3-01",
                             public_notebook=True, bean_analyzer=analyzer)
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()

        def req(path, body=None, auth=None, raw_resp=False):
            c = http.client.HTTPConnection(*server.server_address, timeout=3)
            headers = {"Content-Type": "application/json", "X-Notebook": "1"}
            if auth:
                headers["Authorization"] = "Bearer " + auth
            c.request("GET" if body is None else "POST", path, None if body is None else json.dumps(body), headers)
            r = c.getresponse()
            data = r.read()
            c.close()
            return r.status, (data if raw_resp else json.loads(data))

        try:
            code, bean = req("/api/beans", {"image_data": TINY_PNG_DATA_URL, "active": True})
            self.assertEqual(code, 200)
            self.assertTrue(bean["has_image"])
            self.assertTrue(bean["active"])
            img_code, img_bytes = req(f"/api/beans/{bean['id']}/image", raw_resp=True)
            self.assertEqual((img_code, img_bytes), (200, TINY_PNG))

            deadline = time.time() + 3
            while time.time() < deadline:
                _, bean = req(f"/api/beans/{bean['id']}")
                if bean["ai_status"] == "ready":
                    break
                time.sleep(0.05)
            self.assertEqual(seen, [(True, "image/png")])
            self.assertEqual(bean["name"], "埃塞 · 沃卡水洗")
            self.assertEqual(bean["recipe"]["temp_c"], "93°C")

            # Starting a new brew automatically links the active bean card.
            for p in [self.make_sample(0, 0, 0), self.make_sample(20000, 24000, 20000), self.make_sample(20000, 24000, 22000)]:
                self.assertEqual(req("/v1/samples", p, auth="a" * 48)[0], 200)
            _, detail = req("/api/brews/1")
            self.assertEqual(detail["bean_id"], bean["id"])
            self.assertEqual(detail["bean"], "埃塞 · 沃卡水洗")
            self.assertEqual(detail["bean_card"]["process"], "水洗")
            # Recording dose_g and temp_c automatically deducts from bean inventory.
            code, updated = req("/api/brews/1", {"dose_g": 18, "temp_c": 92.5})
            self.assertEqual((code, updated["temp_c"]), (200, 92.5))
            code, edited = req(f"/api/beans/{bean['id']}", {"roast_date": "2026/09/15"})
            self.assertEqual((code, edited["roast_date"], edited["freshness_stage"]), (200, "2026-09-15", ""))
            self.assertEqual(req(f"/api/beans/{bean['id']}", {"roast_date": "2026-02-30"})[0], 400)
            self.assertEqual(req(f"/api/beans/{bean['id']}")[1]["roast_date"], "2026-09-15")
            self.assertEqual(req(f"/api/beans/{bean['id']}", {"roast_date": ""})[1]["roast_date"], "")
            self.assertEqual(req("/api/brews/1", {"temp_c": 120})[0], 400)
            _, bean_after = req(f"/api/beans/{bean['id']}")
            self.assertEqual((bean_after["weight_g"], bean_after["used_g"], bean_after["remaining_g"], bean_after["remaining_cups"]),
                             (200.0, 18.0, 182.0, 12))
        finally:
            server.shutdown()
            server.server_close()
            thread.join()

    def test_manual_flavor_illustration_preserves_original_and_toggles(self):
        from server.bean_art import BeanIllustrator

        fake_webp = b"RIFF\x20\x00\x00\x00WEBPVP8 " + b"\x00" * 24
        seen_steps = []

        def fake_brief(api_key, bean, image_bytes=None, image_mime=None, **kwargs):
            seen_steps.append(("brief", bean["name"], bool(image_bytes), image_mime))
            return {
                "confirmed_flavors": "茉莉花 · 白桃 · 柑橘蜂蜜",
                "art_summary": "暖米纸上的手绘茉莉花枝与白桃水彩",
                "image_prompt": "Warm botanical ink and watercolor illustration of jasmine and white peach, no text.",
            }

        def fake_draw(api_key, prompt, **kwargs):
            seen_steps.append(("draw", "jasmine" in prompt))
            return fake_webp, "webp"

        illustrator = BeanIllustrator(None, api_key="sk-test-key", brief_caller=fake_brief, draw_caller=fake_draw)
        server = make_server(("127.0.0.1", 0), self.path, "a" * 48, "bookoo-s3-01",
                             public_notebook=True, bean_illustrator=illustrator)
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()

        def req(path, body=None, raw_resp=False):
            c = http.client.HTTPConnection(*server.server_address, timeout=3)
            c.request("GET" if body is None else "POST", path, None if body is None else json.dumps(body),
                      {"Content-Type": "application/json", "X-Notebook": "1"})
            r = c.getresponse()
            data = r.read()
            c.close()
            return r.status, (data if raw_resp else json.loads(data))

        try:
            code, bean = req("/api/beans", {"name": "沃卡水洗", "image_data": TINY_PNG_DATA_URL, "analyze": False})
            self.assertEqual(code, 200)
            self.assertFalse(bean["has_art"])

            code, bean = req(f"/api/beans/{bean['id']}/illustrate", {})
            self.assertEqual(code, 200)
            deadline = time.time() + 3
            while time.time() < deadline:
                _, bean = req(f"/api/beans/{bean['id']}")
                if bean["art_status"] == "ready":
                    break
                time.sleep(0.05)

            self.assertEqual(seen_steps, [("brief", "沃卡水洗", True, "image/png"), ("draw", True)])
            self.assertTrue(bean["has_image"])
            self.assertTrue(bean["has_art"])
            self.assertTrue(bean["show_art"])
            self.assertEqual(bean["art_summary"], "暖米纸上的手绘茉莉花枝与白桃水彩")
            self.assertEqual(bean["notes"], "茉莉花 · 白桃 · 柑橘蜂蜜")

            # Both original image and generated illustration are served cleanly.
            self.assertEqual(req(f"/api/beans/{bean['id']}/image", raw_resp=True), (200, TINY_PNG))
            self.assertEqual(req(f"/api/beans/{bean['id']}/art", raw_resp=True), (200, fake_webp))

            # User can toggle back to showing original photo without losing art.
            code, toggled = req(f"/api/beans/{bean['id']}", {"show_art": False})
            self.assertEqual((code, toggled["show_art"], toggled["has_art"]), (200, False, True))
        finally:
            server.shutdown()
            server.server_close()
            thread.join()

    def test_list_beans_ordered_by_created_date_desc(self):
        from contextlib import closing
        from server import beans
        from server.store import Store

        store = Store(self.path)
        self.addCleanup(store.close)
        with closing(store.connect()) as db:
            b1, _ = beans.create_bean(db, self.path, {"name": "A 早期豆", "active": True})
            time.sleep(0.005)
            b2, _ = beans.create_bean(db, self.path, {"name": "M 中期豆", "active": False})
            time.sleep(0.005)
            b3, _ = beans.create_bean(db, self.path, {"name": "Z 最新豆", "active": False})
            # Updating the oldest active bean must NOT push it above newly added beans.
            beans.update_bean(db, self.path, b1["id"], {"weight_g": 200})
            ordered = beans.list_beans(db, db_path=self.path)
            self.assertEqual([b["id"] for b in ordered], [b3["id"], b2["id"], b1["id"]])

    def test_client_error_endpoint_records_sanitized_events(self):
        from contextlib import closing
        from server.store import Store

        server = make_server(("127.0.0.1", 0), self.path, "a" * 48, "bookoo-s3-01", public_notebook=True)
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        try:
            c = http.client.HTTPConnection(*server.server_address, timeout=3)
            c.request(
                "POST",
                "/api/client-error",
                json.dumps({"kind": "share_fail", "message": "NotAllowedError: share failed", "source": "shared-pour-36.jpg", "path": "/coffee/"}),
                {"Content-Type": "application/json", "X-Notebook": "1", "User-Agent": "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0) Safari/604.1"},
            )
            r = c.getresponse()
            body = json.loads(r.read())
            c.close()
            self.assertEqual((r.status, body.get("ok")), (200, True))
            store = Store(self.path)
            self.addCleanup(store.close)
            with closing(store.connect()) as db:
                rows = [dict(x) for x in db.execute("SELECT kind, message, source, ua_short FROM client_errors")]
            self.assertEqual(len(rows), 1)
            self.assertEqual(rows[0]["kind"], "share_fail")
            self.assertEqual(rows[0]["ua_short"], "iOS-Safari")

            # Verify zero-PII funnel event tracking endpoint
            c2 = http.client.HTTPConnection(*server.server_address, timeout=3)
            c2.request(
                "POST",
                "/api/event",
                json.dumps({"event": "page_open", "detail": "personal_owner:empty"}),
                {"Content-Type": "application/json", "X-Notebook": "1", "User-Agent": "Mozilla/5.0 (iPhone) MicroMessenger/8.0"},
            )
            r2 = c2.getresponse()
            body2 = json.loads(r2.read())
            c2.close()
            self.assertEqual((r2.status, body2.get("ok")), (200, True))
            with closing(store.connect()) as db:
                evs = [dict(x) for x in db.execute("SELECT event, detail, ua_short FROM ux_events")]
            self.assertEqual(evs, [{"event": "page_open", "detail": "personal_owner:empty", "ua_short": "iOS-WeChat"}])
        finally:
            server.shutdown()
            server.server_close()
            thread.join()

    def test_cross_bar_shared_bean_share_import_and_aggregation(self):
        server = make_server(("127.0.0.1", 0), self.path, "a" * 48, "bookoo-s3-01", public_notebook=True)
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()

        def req(path, body=None, cookie=None, raw_resp=False):
            c = http.client.HTTPConnection(*server.server_address, timeout=3)
            headers = {"Content-Type": "application/json", "X-Notebook": "1"}
            if cookie:
                headers["Cookie"] = cookie
            c.request("GET" if body is None else "POST", path, None if body is None else json.dumps(body), headers)
            r = c.getresponse()
            data = r.read()
            set_cookies = r.headers.get_all("Set-Cookie") or []
            c.close()
            return r.status, (data if raw_resp else json.loads(data)), "; ".join(sc.split(";", 1)[0] for sc in set_cookies)

        try:
            # 1) Create bean on main bar + manual brew + sensory tasting
            code, b1, _ = req("/api/beans", {
                "name": "黄老师 135 日晒", "roaster": "黄老师", "origin": "埃塞俄比亚",
                "process": "日晒", "notes": "芒果 · 杏桃", "weight_g": 200,
                "image_data": TINY_PNG_DATA_URL, "analyze": False,
            })
            self.assertEqual(code, 200)
            code, br1, _ = req("/api/brews/manual", {
                "source": "manual", "duration_s": 190, "final_g": 300,
                "dose_g": 20, "temp_c": 91, "bean_id": b1["id"],
            })
            self.assertEqual(code, 200)
            code, _, _ = req(f"/api/brews/{br1['id']}/comments", {
                "author": "Stans", "content": "十段很甜",
                "sensory": {"radar": {"aroma": 4, "acidity": 4, "sweetness": 5, "body": 3, "aftertaste": 4}, "colors": ["orange"], "notes": ["芒果"]},
            })
            self.assertEqual(code, 200)

            # 2) Mint share code for this bean
            code, sh, _ = req(f"/api/beans/{b1['id']}/share", {})
            self.assertEqual(code, 200)
            shared_code = sh["shared_code"]
            self.assertTrue(len(shared_code) >= 6)

            # 3) Friend claims personal bar /s/bar607/ and imports the same bean in one tap
            code, sp_res, sp_cookie = req("/api/spaces", {
                "title": "607的吧台", "slug": "bar607", "passcode": "6070", "subtitle": "泰摩秤手冲",
            })
            self.assertEqual(code, 200)
            code, imp, _ = req("/s/bar607/api/beans/import", {"shared_code": shared_code}, cookie=sp_cookie)
            self.assertEqual(code, 200)
            self.assertFalse(imp["already_existed"])
            b2 = imp["bean"]
            self.assertEqual(b2["name"], "黄老师 135 日晒")
            self.assertEqual(b2["shared_code"], shared_code)
            self.assertTrue(b2["has_image"])
            # Cloned bean photo is directly served on the new bar
            img_code, img_bytes, _ = req(f"/s/bar607/api/beans/{b2['id']}/image", raw_resp=True)
            self.assertEqual((img_code, img_bytes), (200, TINY_PNG))
            # Idempotent re-import does not duplicate
            code, imp2, _ = req("/s/bar607/api/beans/import", {"shared_code": shared_code}, cookie=sp_cookie)
            self.assertEqual((code, imp2["already_existed"], imp2["bean"]["id"]), (200, True, b2["id"]))

            # 4) Friend logs a brew + tasting on /s/bar607/
            code, br2, _ = req("/s/bar607/api/brews/manual", {
                "source": "web_ble", "duration_s": 145, "final_g": 240,
                "dose_g": 15, "temp_c": 90, "bean_id": b2["id"],
            }, cookie=sp_cookie)
            self.assertEqual(code, 200)
            code, _, _ = req(f"/s/bar607/api/brews/{br2['id']}/comments", {
                "author": "607", "content": "四段尾段降到90度不涩了",
                "sensory": {"radar": {"aroma": 5, "acidity": 4, "sweetness": 4, "body": 4, "aftertaste": 5}, "colors": ["yellow"], "notes": ["白桃"]},
            }, cookie=sp_cookie)
            self.assertEqual(code, 200)

            # 5) Shared bean hub aggregates BOTH bars' brews, overlaid 5D radars & recipes
            code, hub, _ = req(f"/api/shared-bean/{shared_code}")
            self.assertEqual(code, 200)
            self.assertEqual(hub["stats"]["bar_count"], 2)
            self.assertEqual(hub["stats"]["brew_count"], 2)
            self.assertEqual(hub["stats"]["tasting_count"], 2)
            self.assertEqual(len(hub["sensory_summary"]["layers"]), 2)
            self.assertEqual({r["bar_title"] for r in hub["recipes"]}, {"分杯", "607的吧台"})
            # Shared media endpoint also works publicly
            mcode, mbytes, _ = req(f"/api/shared-bean/{shared_code}/image", raw_resp=True)
            self.assertEqual((mcode, mbytes), (200, TINY_PNG))

            # 6) Direct used_g + weight_g calibration persists offset & continues tracking future brews
            code, upd, _ = req(f"/s/bar607/api/beans/{b2['id']}", {"weight_g": 150, "used_g": 45.5}, cookie=sp_cookie)
            self.assertEqual(code, 200)
            self.assertEqual(upd["weight_g"], 150.0)
            self.assertEqual(upd["used_g"], 45.5)
            self.assertEqual(upd["remaining_g"], 104.5)
            code, _, _ = req("/s/bar607/api/brews/manual", {
                "source": "manual", "duration_s": 135, "final_g": 240,
                "dose_g": 15, "temp_c": 91, "bean_id": b2["id"],
            }, cookie=sp_cookie)
            self.assertEqual(code, 200)
            code, b2_after, _ = req(f"/s/bar607/api/beans", cookie=sp_cookie)
            self.assertEqual(code, 200)
            got = next(x for x in b2_after if x["id"] == b2["id"])
            self.assertEqual(got["used_g"], 60.5)
            self.assertEqual(got["remaining_g"], 89.5)
        finally:
            server.shutdown()
            server.server_close()
            thread.join()

    def test_delete_bean_unlinks_brews_promotes_next_active_cleans_media_and_enforces_owner_auth(self):
        from contextlib import closing
        from server import bean_art, cache_media
        from server.store import Store

        fake_webp = b"RIFF\x20\x00\x00\x00WEBPVP8 " + b"\x00" * 24
        server = make_server(("127.0.0.1", 0), self.path, "a" * 48, "bookoo-s3-01", public_notebook=True)
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()

        def req(path, body=None, cookie=None, raw_resp=False):
            c = http.client.HTTPConnection(*server.server_address, timeout=3)
            headers = {"Content-Type": "application/json", "X-Notebook": "1"}
            if cookie:
                headers["Cookie"] = cookie
            c.request("GET" if body is None else "POST", path, None if body is None else json.dumps(body), headers)
            r = c.getresponse()
            data = r.read()
            set_cookies = r.headers.get_all("Set-Cookie") or []
            c.close()
            return r.status, (data if raw_resp else json.loads(data)), "; ".join(sc.split(";", 1)[0] for sc in set_cookies)

        try:
            # Create personal space /s/delbar/ so we can verify owner vs visitor and cross-space isolation
            code, _, sp_cookie = req("/api/spaces", {
                "title": "删除测试吧台", "slug": "delbar", "passcode": "4321",
            })
            self.assertEqual(code, 200)

            # Create 3 beans in personal space: photo-less b1, older b2, active photo+art b3
            code, b1, _ = req("/s/delbar/api/beans", {"name": "无图测试豆", "active": False, "analyze": False}, cookie=sp_cookie)
            self.assertEqual(code, 200)
            time.sleep(0.01)
            code, b2, _ = req("/s/delbar/api/beans", {"name": "次新豆子", "active": False, "analyze": False}, cookie=sp_cookie)
            self.assertEqual(code, 200)
            time.sleep(0.01)
            code, b3, _ = req("/s/delbar/api/beans", {
                "name": "当前在喝豆", "image_data": TINY_PNG_DATA_URL, "active": True, "analyze": False,
            }, cookie=sp_cookie)
            self.assertEqual(code, 200)

            # Save generated art for b3 and warm media cache
            bean_art.save_art(self.path, b3["id"], fake_webp, "webp")
            store = Store(self.path)
            self.addCleanup(store.close)
            with closing(store.connect()) as db:
                with db:
                    db.execute("UPDATE beans SET art_ext='webp', art_status='ready' WHERE id=?", (b3["id"],))
            self.assertEqual(req(f"/s/delbar/api/beans/{b3['id']}/image", cookie=sp_cookie, raw_resp=True)[0], 200)
            self.assertEqual(req(f"/s/delbar/api/beans/{b3['id']}/art", cookie=sp_cookie, raw_resp=True)[0], 200)
            img_path = Path(self.path).parent / "beans" / f"bean-{b3['id']}.png"
            art_path = Path(self.path).parent / "beans" / f"bean-{b3['id']}-art.webp"
            self.assertTrue(img_path.is_file())
            self.assertTrue(art_path.is_file())
            self.assertTrue(cache_media.DEFAULT_MEDIA_CACHE.file_version(img_path))
            self.assertTrue(cache_media.DEFAULT_MEDIA_CACHE.file_version(art_path))

            # Create 2 brews linked to b3: one with brew comment + review, one with empty brews.bean text
            code, br1, _ = req("/s/delbar/api/brews/manual", {
                "source": "manual", "duration_s": 140, "final_g": 240, "dose_g": 15, "bean_id": b3["id"],
            }, cookie=sp_cookie)
            self.assertEqual(code, 200)
            code, _, _ = req(f"/s/delbar/api/brews/{br1['id']}/comments", {
                "author": "Tester", "content": "甜感很足",
            }, cookie=sp_cookie)
            self.assertEqual(code, 200)
            code, br2, _ = req("/s/delbar/api/brews/manual", {
                "source": "manual", "duration_s": 150, "final_g": 250, "dose_g": 15, "bean_id": b3["id"],
            }, cookie=sp_cookie)
            self.assertEqual(code, 200)
            with closing(store.connect()) as db:
                with db:
                    db.execute("UPDATE brews SET bean='' WHERE id=?", (br2["id"],))
                    db.execute(
                        "INSERT INTO brew_reviews(brew_id, status, model, summary, updated_ms) "
                        "VALUES (?, 'ready', 'test', 'ok', 1)",
                        (br1["id"],),
                    )

            # Create a bean on main bar to test cross-space 404
            code, main_bean, _ = req("/api/beans", {"name": "主吧台豆", "active": True, "analyze": False})
            self.assertEqual(code, 200)

            # Visitor without owner cookie on personal space gets 403
            self.assertEqual(req(f"/s/delbar/api/beans/{b3['id']}/delete", {})[0], 403)
            # Cross-space bean ID and missing ID return 404
            self.assertEqual(req(f"/s/delbar/api/beans/{main_bean['id']}/delete", {}, cookie=sp_cookie)[0], 404)
            self.assertEqual(req(f"/api/beans/{b3['id']}/delete", {})[0], 404)
            self.assertEqual(req("/s/delbar/api/beans/99999/delete", {}, cookie=sp_cookie)[0], 404)

            # Owner deletes active bean b3 -> promotes most recently updated remaining bean (b2)
            code, del_res, _ = req(f"/s/delbar/api/beans/{b3['id']}/delete", {}, cookie=sp_cookie)
            self.assertEqual(code, 200)
            self.assertTrue(del_res["ok"])
            self.assertEqual(del_res["id"], b3["id"])
            self.assertIn("_versions", del_res)
            self.assertEqual(del_res["active_bean"]["id"], b2["id"])
            self.assertTrue(del_res["active_bean"]["active"])

            # Deleted bean is removed from GET /api/beans and media files + cache are cleaned up
            code, remaining, _ = req("/s/delbar/api/beans", cookie=sp_cookie)
            self.assertEqual(code, 200)
            self.assertEqual({x["id"] for x in remaining}, {b1["id"], b2["id"]})
            self.assertFalse(img_path.exists())
            self.assertFalse(art_path.exists())
            self.assertEqual(req(f"/s/delbar/api/beans/{b3['id']}/image", cookie=sp_cookie, raw_resp=True)[0], 404)
            self.assertEqual(req(f"/s/delbar/api/beans/{b3['id']}/art", cookie=sp_cookie, raw_resp=True)[0], 404)
            self.assertEqual(cache_media.DEFAULT_MEDIA_CACHE.file_version(img_path), "")
            self.assertEqual(cache_media.DEFAULT_MEDIA_CACHE.file_version(art_path), "")

            # Historical brews, comments, and reviews remain intact with bean_id=None and readable bean name
            code, d1, _ = req(f"/s/delbar/api/brews/{br1['id']}", cookie=sp_cookie)
            self.assertEqual(code, 200)
            self.assertIsNone(d1["bean_id"])
            self.assertEqual(d1["bean"], "当前在喝豆")
            self.assertEqual(len(d1["comments"]), 1)
            self.assertEqual(d1["comments"][0]["content"], "甜感很足")
            self.assertIsNotNone(d1["ai_review"])
            self.assertEqual(d1["ai_review"]["summary"], "ok")
            code, d2, _ = req(f"/s/delbar/api/brews/{br2['id']}", cookie=sp_cookie)
            self.assertEqual(code, 200)
            self.assertIsNone(d2["bean_id"])
            self.assertEqual(d2["bean"], "当前在喝豆")

            # Owner can also delete photo-less bean b1 and last remaining bean b2
            code, del_b1, _ = req(f"/s/delbar/api/beans/{b1['id']}/delete", {}, cookie=sp_cookie)
            self.assertEqual((code, del_b1["active_bean"]["id"]), (200, b2["id"]))
            code, del_b2, _ = req(f"/s/delbar/api/beans/{b2['id']}/delete", {}, cookie=sp_cookie)
            self.assertEqual((code, del_b2["active_bean"]), (200, None))
            self.assertEqual(req("/s/delbar/api/beans", cookie=sp_cookie)[1], [])
        finally:
            server.shutdown()
            server.server_close()
            thread.join()

    def test_update_bean_metadata_saves_all_fields_and_propagates_rename_to_brews(self):
        server = make_server(("127.0.0.1", 0), self.path, "a" * 48, "bookoo-s3-01", public_notebook=True)
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()

        def req(path, body=None):
            c = http.client.HTTPConnection(*server.server_address, timeout=3)
            c.request(
                "GET" if body is None else "POST",
                path,
                None if body is None else json.dumps(body),
                {"Content-Type": "application/json", "X-Notebook": "1"},
            )
            r = c.getresponse()
            data = json.loads(r.read())
            c.close()
            return r.status, data

        try:
            code, bean = req("/api/beans", {"name": "识别错误豆名", "active": True, "analyze": False})
            self.assertEqual(code, 200)
            code, brew = req("/api/brews/manual", {
                "source": "manual", "duration_s": 140, "final_g": 240,
                "dose_g": 15, "temp_c": 92, "bean_id": bean["id"],
            })
            self.assertEqual(code, 200)
            self.assertEqual(brew["bean"], "识别错误豆名")

            meta_payload = {
                "name": "巴拿马 · 翡翠庄园绿标瑰夏",
                "roaster": "冶光",
                "origin": "巴拿马 波奎特",
                "variety": "瑰夏",
                "process": "水洗",
                "roast_level": "浅烘",
                "notes": "茉莉花 · 佛手柑 · 白桃",
            }
            code, updated = req(f"/api/beans/{bean['id']}", meta_payload)
            self.assertEqual(code, 200)
            for field, expected in meta_payload.items():
                self.assertEqual(updated[field], expected)

            code, fetched = req(f"/api/beans/{bean['id']}")
            self.assertEqual(code, 200)
            for field, expected in meta_payload.items():
                self.assertEqual(fetched[field], expected)

            code, brew_after = req(f"/api/brews/{brew['id']}")
            self.assertEqual(code, 200)
            self.assertEqual(brew_after["bean"], meta_payload["name"])
            self.assertEqual(brew_after["bean_card"]["roaster"], meta_payload["roaster"])
            self.assertEqual(brew_after["bean_card"]["notes"], meta_payload["notes"])
        finally:
            server.shutdown()
            server.server_close()
            thread.join()

    def test_inflight_analyzer_and_illustrator_exit_cleanly_when_bean_deleted(self):
        from contextlib import closing
        from server import beans
        from server.bean_art import BeanIllustrator
        from server.store import Store

        fake_webp = b"RIFF\x20\x00\x00\x00WEBPVP8 " + b"\x00" * 24
        store = Store(self.path)
        self.addCleanup(store.close)
        with closing(store.connect()) as db:
            b_ocr, _ = beans.create_bean(db, self.path, {"name": "识卡中被删", "image_data": TINY_PNG_DATA_URL})
            b_art, _ = beans.create_bean(db, self.path, {"name": "绘图中被删", "image_data": TINY_PNG_DATA_URL})

        ocr_entered = threading.Event()
        ocr_release = threading.Event()

        def slow_ocr(api_key, bean, image_bytes=None, image_mime=None, model="", effort=""):
            ocr_entered.set()
            ocr_release.wait(timeout=3)
            return {
                "name": "不应该写回", "roaster": "", "origin": "", "variety": "", "process": "",
                "roast_level": "", "roast_date": "", "flavor_notes": "", "weight_g": 0,
                "recipe": {
                    "dose_g": 15, "water_g": 240, "ratio": "1:16", "temp_c": "92°C",
                    "grind": "中细", "target_time": "2:20", "steps": ["注水"], "tip": "无",
                },
            }

        art_entered = threading.Event()
        art_release = threading.Event()

        def slow_brief(api_key, bean, image_bytes=None, image_mime=None, **kwargs):
            return {
                "confirmed_flavors": "柑橘 · 蜂蜜",
                "art_summary": "柑橘水彩",
                "image_prompt": "Warm botanical watercolor illustration of citrus, no text.",
            }

        def slow_draw(api_key, prompt, **kwargs):
            art_entered.set()
            art_release.wait(timeout=3)
            return fake_webp, "webp"

        analyzer = BeanAnalyzer(store, api_key="sk-test-key", caller=slow_ocr)
        illustrator = BeanIllustrator(store, api_key="sk-test-key", brief_caller=slow_brief, draw_caller=slow_draw)

        t_ocr = threading.Thread(target=analyzer._run, args=(b_ocr["id"],))
        t_art = threading.Thread(target=illustrator._run, args=(b_art["id"],))
        t_ocr.start()
        t_art.start()
        self.assertTrue(ocr_entered.wait(timeout=3))
        self.assertTrue(art_entered.wait(timeout=3))

        # Delete both beans while AI jobs are in-flight
        with closing(store.connect()) as db:
            beans.delete_bean(db, self.path, b_ocr["id"], space_id=0)
            beans.delete_bean(db, self.path, b_art["id"], space_id=0)

        ocr_release.set()
        art_release.set()
        t_ocr.join(timeout=3)
        t_art.join(timeout=3)
        self.assertFalse(t_ocr.is_alive())
        self.assertFalse(t_art.is_alive())

        # Neither bean exists and no orphaned image or art files remain on disk
        with closing(store.connect()) as db:
            self.assertEqual(beans.list_beans(db, db_path=self.path), [])
        beans_dir = Path(self.path).parent / "beans"
        for bid in (b_ocr["id"], b_art["id"]):
            for suffix in ("", "-art"):
                for ext in ("jpg", "png", "webp"):
                    self.assertFalse((beans_dir / f"bean-{bid}{suffix}.{ext}").exists())

    def test_shared_bean_hub_returns_curves_stages_radar_keys_and_degrades_cleanly(self):
        from contextlib import closing
        from server.store import Store

        server = make_server(("127.0.0.1", 0), self.path, "a" * 48, "bookoo-s3-01", public_notebook=True)
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()

        def req(path, body=None, cookie=None):
            c = http.client.HTTPConnection(*server.server_address, timeout=3)
            headers = {"Content-Type": "application/json", "X-Notebook": "1"}
            if cookie:
                headers["Cookie"] = cookie
            c.request("GET" if body is None else "POST", path, None if body is None else json.dumps(body), headers)
            r = c.getresponse()
            data = json.loads(r.read())
            set_cookies = r.headers.get_all("Set-Cookie") or []
            c.close()
            return r.status, data, "; ".join(sc.split(";", 1)[0] for sc in set_cookies)

        try:
            code, b1, _ = req("/api/beans", {
                "name": "巴拿马 翡翠瑰夏", "roaster": "山丘烘焙", "origin": "巴拿马",
                "process": "水洗", "notes": "茉莉 · 白桃", "weight_g": 150, "analyze": False,
            })
            self.assertEqual(code, 200)
            code, br1, _ = req("/api/brews/manual", {
                "source": "manual", "duration_s": 145, "final_g": 240,
                "dose_g": 15, "temp_c": 92, "grind_eval": "C40 24格", "bean_id": b1["id"],
            })
            self.assertEqual(code, 200)
            code, _, _ = req(f"/api/brews/{br1['id']}/comments", {
                "author": "阿泽", "content": "花香很透亮",
                "sensory": {"radar": {"aroma": 5, "acidity": 4, "sweetness": 4, "body": 3, "aftertaste": 5}, "colors": ["green"], "notes": ["茉莉花"]},
            })
            self.assertEqual(code, 200)

            code, sh, _ = req(f"/api/beans/{b1['id']}/share", {})
            self.assertEqual(code, 200)
            shared_code = sh["shared_code"]

            # Second space imports the bean and logs a brew + sensory tasting
            code, _, sp_cookie = req("/api/spaces", {
                "title": "林的吧台", "slug": "linbar", "passcode": "1234",
            })
            self.assertEqual(code, 200)
            code, imp, _ = req("/s/linbar/api/beans/import", {"shared_code": shared_code}, cookie=sp_cookie)
            self.assertEqual(code, 200)
            b2 = imp["bean"]
            code, br2, _ = req("/s/linbar/api/brews/manual", {
                "source": "manual", "duration_s": 160, "final_g": 240,
                "dose_g": 15, "temp_c": 90, "grind_eval": "中细", "bean_id": b2["id"],
            }, cookie=sp_cookie)
            self.assertEqual(code, 200)
            code, _, _ = req(f"/s/linbar/api/brews/{br2['id']}/comments", {
                "author": "林", "content": "尾韵白桃甜",
                "sensory": {"radar": {"aroma": 4, "acidity": 5, "sweetness": 5, "body": 3, "aftertaste": 4}, "colors": ["yellow"], "notes": ["白桃"]},
            }, cookie=sp_cookie)
            self.assertEqual(code, 200)

            # Insert a brew without any recorded points to verify graceful degradation
            store = Store(self.path)
            with closing(store.connect()) as db, db:
                db.execute(
                    "INSERT INTO brews (space_id, device_id, bean_id, started_ms, last_received_ms, duration_ms, final_cg, dose_g, temp_c, source, status, manual_points_json) "
                    "VALUES (0, 'bookoo-s3-01', ?, ?, ?, 120000, 22500, 15.0, 91.0, 'scale', 'done', '')",
                    (b1["id"], 1700000000000, 1700000120000),
                )

            for ep in (f"/api/beans/{b1['id']}/shared", f"/api/shared-bean/{shared_code}"):
                code, hub, _ = req(ep)
                self.assertEqual(code, 200)
                layers = hub["sensory_summary"]["layers"]
                self.assertEqual(len(layers), 2)
                layer_keys = {l["radar_layer_key"] for l in layers}
                self.assertTrue(all(isinstance(k, str) and k for k in layer_keys))

                by_bar = {r["bar_title"]: r for r in hub["recipes"] if r["curve"]}
                self.assertEqual(set(by_bar.keys()), {"分杯", "林的吧台"})
                for title, rec in by_bar.items():
                    self.assertLessEqual(len(rec["curve"]), 24)
                    self.assertGreaterEqual(len(rec["curve"]), 2)
                    self.assertTrue(all(isinstance(pt, list) and len(pt) == 2 for pt in rec["curve"]))
                    self.assertGreaterEqual(len(rec["pour_stages"]), 1)
                    st0 = rec["pour_stages"][0]
                    for field in ("label", "start_s", "pour_end_s", "hold_end_s", "target_g"):
                        self.assertIn(field, st0)
                    self.assertIn(rec["radar_layer_key"], layer_keys)
                # Cross-space privacy: non-current-space recipe keeps brew_id=None
                self.assertIsNone(by_bar["林的吧台"]["brew_id"])
                self.assertIsNotNone(by_bar["分杯"]["brew_id"])

                # Pointless brew degrades cleanly to empty curve & stages
                empty_recs = [r for r in hub["recipes"] if not r["curve"]]
                self.assertEqual(len(empty_recs), 1)
                self.assertEqual(empty_recs[0]["curve"], [])
                self.assertEqual(empty_recs[0]["pour_stages"], [])
        finally:
            server.shutdown()
            server.server_close()
            thread.join()


if __name__ == "__main__":
    unittest.main()
