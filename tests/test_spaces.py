import base64
import http.client
import json
import tempfile
import threading
import unittest
from contextlib import closing
from pathlib import Path

from server import ai_review, beans, collector, comment_coach, latte_art, spaces

TINY_PNG = (
    "data:image/png;base64,"
    + base64.b64encode(
        b"\x89PNG\r\n\x1a\n\x00\x00\x00\rIHDR\x00\x00\x00\x01\x00\x00\x00\x01"
        b"\x08\x02\x00\x00\x00\x90wS\xde\x00\x00\x00\x0cIDATx\x9cc\xf8\xcf\xc0"
        b"\x00\x00\x03\x01\x01\x00\x18\xdd\x8d\xb0\x00\x00\x00\x00IEND\xaeB`\x82"
    ).decode("ascii")
)


class MultiSpaceTests(unittest.TestCase):
    def _start(self, db_path, *, with_mock_ai=False):
        token = "s" * 32
        reviewer = None
        latte_coach = None
        c_coach = None
        b_analyzer = None
        if with_mock_ai:
            def fake_review(key, ctx, model="m", effort="low"):
                return {
                    "model": "mock", "effort": "low", "summary": "甜感不错，尾段稍拖",
                    "extraction_tendency": "均衡", "diagnosis": ["后段流速偏慢"],
                    "next_steps": ["提早收尾"],
                    "next_recipe": {"focus": "提早 10 秒断水", "params": "15g/240g", "steps": ["0:00 45g"], "timeline": []},
                    "taste_adjustments": {"if_sour_or_weak": "升温", "if_bitter_or_astringent": "降温"},
                    "input_tokens": 10, "output_tokens": 10,
                }
            reviewer = ai_review.Reviewer(None, api_key="sk-test", model="gpt-6.2-sol", caller=fake_review, triage_caller=None, freshness_caller=None)
            def fake_latte(key, img, mime, meta, model="m"):
                return {
                    "detected_pattern": "爱心", "overall_score": 76,
                    "scores": {"foam": 4, "contrast": 4, "symmetry": 3, "pull_through": 4},
                    "verdict": "对称略偏左", "issues": ["起图稍靠左"], "strength": "奶泡细腻",
                    "next_drill": {"focus": "正中起图", "milk_tip": "少打发 2 秒", "pour_tip": "贴液面推", "pattern_guide": "heart"},
                }
            latte_coach = latte_art.LatteCoach(None, api_key="sk-test", model="gpt-6.2-sol", caller=fake_latte)
            def fake_cmt(key, payload, image_bytes=None, image_mime=None, model="m"):
                return {
                    "reply": "收到，下杯可略调细一点。", "is_coffee_bed": False, "guide_caption": "",
                    "guide_edit_prompt": "", "should_update_bean_recipe": False, "evolution_note": "",
                    "evolved_recipe": {"dose_g": 15, "water_g": 240, "ratio": "1:16", "temp_c": "92", "grind": "中细", "target_time": "2:20", "steps": [], "tip": ""},
                }
            c_coach = comment_coach.CommentCoach(None, api_key="sk-test", model="gpt-6.2-sol", caller=fake_cmt, triage_caller=lambda *a, **k: {"is_spam": False, "taste_tag": "balanced", "has_taste_feedback": True, "needs_pour_guide": False})
            b_analyzer = beans.BeanAnalyzer(None, api_key="sk-test", caller=lambda *a, **k: {
                "name": "花魁", "roaster": "", "origin": "埃塞", "variety": "", "process": "日晒",
                "roast_level": "浅烘", "roast_date": "", "flavor_notes": "草莓 · 花香", "weight_g": 200,
                "recipe": {"dose_g": 15, "water_g": 240, "ratio": "1:16", "temp_c": "92°C", "grind": "中细", "target_time": "2:20", "steps": ["0:00 45g"], "tip": "稳流"},
            }, triage_caller=None, freshness_caller=None)

        srv = collector.make_server(
            ("127.0.0.1", 0), str(db_path), token, "bookoo-s3-01",
            public_notebook=True, reviewer=reviewer, bean_analyzer=b_analyzer,
            comment_coach=c_coach, latte_coach=latte_coach,
        )
        t = threading.Thread(target=srv.serve_forever, daemon=True)
        t.start()
        return srv, srv.server_address[1]

    def _req(self, port, method, path, body=None, headers=None, expect_json=True):
        conn = http.client.HTTPConnection("127.0.0.1", port, timeout=5)
        hdrs = dict(headers or {})
        raw = None
        if body is not None:
            raw = json.dumps(body).encode("utf-8")
            hdrs.setdefault("Content-Type", "application/json")
            hdrs.setdefault("X-Notebook", "1")
        conn.request(method, path, body=raw, headers=hdrs)
        resp = conn.getresponse()
        data = resp.read()
        resp_hdrs = resp.headers
        conn.close()
        parsed = json.loads(data.decode("utf-8")) if (expect_json and data) else data
        return resp.status, parsed, resp_hdrs

    def test_claim_one_per_user_isolation_permissions_unlock_and_ssr_paths(self):
        with tempfile.TemporaryDirectory() as td:
            db_path = Path(td) / "readings.sqlite3"
            srv, port = self._start(db_path)
            try:
                owner_a = {"X-Guest-Id": "a" * 32, "X-Forwarded-For": "203.0.113.10"}
                friend_b = {"X-Guest-Id": "b" * 32, "X-Forwarded-For": "203.0.113.20"}
                other_c = {"X-Guest-Id": "c" * 32, "X-Forwarded-For": "203.0.113.10"}
                other_d = {"X-Guest-Id": "d" * 32, "X-Forwarded-For": "203.0.113.10"}

                # Seed a main bar bean & manual brew
                st, main_bean, _ = self._req(port, "POST", "/api/beans", {"name": "主吧瑰夏", "active": True, "analyze": False}, headers=owner_a)
                self.assertEqual(st, 200)
                st, main_brew, _ = self._req(port, "POST", "/api/brews/manual", {"source": "manual", "duration_s": 135, "final_g": 230, "dose_g": 15, "bean_id": main_bean["id"]}, headers=owner_a)
                self.assertEqual(st, 200)

                # Reserved slug rejected
                st, _, _ = self._req(port, "POST", "/api/spaces", {"title": "系统", "slug": "admin", "passcode": "1234"}, headers=owner_a)
                self.assertEqual(st, 400)

                # Owner A claims their personal space
                st, created, hdrs = self._req(port, "POST", "/api/spaces", {
                    "title": "阿明的手冲角", "slug": "aming-bar", "passcode": "pour2026", "subtitle": "日晒豆爱好者",
                }, headers=owner_a)
                self.assertEqual(st, 200)
                self.assertEqual(created["space"]["slug"], "aming-bar")
                self.assertEqual(created["space"]["ai_quota"]["limit"], 16)
                self.assertEqual(created["url"], "./s/aming-bar/")
                set_cookies = hdrs.get_all("Set-Cookie") or []
                self.assertTrue(any("bookoo_space_owner=" in c for c in set_cookies))

                # Owner A cannot claim a 2nd space (1 per user)
                st, err2, _ = self._req(port, "POST", "/api/spaces", {
                    "title": "阿明二号店", "slug": "aming-bar2", "passcode": "pour2026",
                }, headers=owner_a)
                self.assertEqual(st, 400)
                self.assertIn("每人限认领 1 间", err2["error"])

                # Same IP rate limit: 2nd user succeeds, 3rd user in same hour gets 429
                st, _, _ = self._req(port, "POST", "/api/spaces", {"title": "邻居吧台", "slug": "neighbor-1", "passcode": "9999"}, headers=other_c)
                self.assertEqual(st, 200)
                st, _, _ = self._req(port, "POST", "/api/spaces", {"title": "第三吧台", "slug": "neighbor-2", "passcode": "9999"}, headers=other_d)
                self.assertEqual(st, 429)

                # Main bar /api/status surfaces my_space for Owner A
                st, main_status, _ = self._req(port, "GET", "/api/status", headers=owner_a)
                self.assertEqual(st, 200)
                self.assertEqual(main_status["my_space"]["slug"], "aming-bar")

                # Missing trailing slash redirects with relative Location (subpath safe!)
                st, _, rhdrs = self._req(port, "GET", "/s/aming-bar?brew=2", expect_json=False)
                self.assertEqual(st, 308)
                self.assertEqual(rhdrs.get("Location"), "aming-bar/?brew=2")

                # SSR HTML rewrites bundle/poster paths to ../../ and isolates data
                st, html_bytes, _ = self._req(port, "GET", "/s/aming-bar/", headers=owner_a, expect_json=False)
                self.assertEqual(st, 200)
                html = html_bytes.decode("utf-8")
                self.assertIn('src="../../bundle.js?v=', html)
                self.assertIn('data-poster-src="../../share_poster.js?v=', html)
                self.assertIn("阿明的手冲角", html)
                self.assertNotIn("主吧瑰夏", html)

                # Owner A adds bean, brew, latte inside /s/aming-bar/
                st, sp_bean, _ = self._req(port, "POST", "/s/aming-bar/api/beans", {"name": "阿明花魁", "active": True, "analyze": False}, headers=owner_a)
                self.assertEqual(st, 200)
                st, sp_brew, _ = self._req(port, "POST", "/s/aming-bar/api/brews/manual", {
                    "source": "web_timer", "duration_s": 140, "final_g": 240, "dose_g": 15, "bean_id": sp_bean["id"],
                }, headers=owner_a)
                self.assertEqual(st, 200)
                st, sp_latte, _ = self._req(port, "POST", "/s/aming-bar/api/latte", {"image_data": TINY_PNG, "pattern": "爱心", "analyze": False}, headers=owner_a)
                self.assertEqual(st, 200)

                # Main bar active bean was NOT deactivated by personal space bean!
                st, main_st_check, _ = self._req(port, "GET", "/api/status", headers=owner_a)
                self.assertEqual(main_st_check["active_bean"]["id"], main_bean["id"])

                # Cross-space isolation: main bar items are 404 inside /s/aming-bar/ and vice versa
                st, _, _ = self._req(port, "GET", f"/s/aming-bar/api/brews/{main_brew['id']}", headers=owner_a)
                self.assertEqual(st, 404)
                st, _, _ = self._req(port, "GET", f"/api/brews/{sp_brew['id']}", headers=owner_a)
                self.assertEqual(st, 404)
                st, _, _ = self._req(port, "GET", f"/api/latte/{sp_latte['id']}/image", headers=owner_a, expect_json=False)
                self.assertEqual(st, 404)

                # Friend B visits /s/aming-bar/: read-only owner checks
                st, f_boot, _ = self._req(port, "GET", "/s/aming-bar/api/bootstrap", headers=friend_b)
                self.assertEqual(st, 200)
                self.assertFalse(f_boot["status"]["space"]["is_owner"])
                self.assertIsNone(f_boot["status"]["latest"])

                # Friend B CAN like, taste calibrate, comment, and like latte
                st, _, _ = self._req(port, "POST", f"/s/aming-bar/api/brews/{sp_brew['id']}", {"liked": True, "taste_feedback": "balanced"}, headers=friend_b)
                self.assertEqual(st, 200)
                st, cmt_res, _ = self._req(port, "POST", f"/s/aming-bar/api/brews/{sp_brew['id']}/comments", {"content": "很甜很干净"}, headers=friend_b)
                self.assertEqual(st, 200)
                friend_cmt_id = cmt_res["comments"][-1]["id"]
                st, _, _ = self._req(port, "POST", f"/s/aming-bar/api/latte/{sp_latte['id']}", {"liked": True}, headers=friend_b)
                self.assertEqual(st, 200)

                # Friend B CANNOT mutate owner resources (403)
                for path, payload in [
                    ("/s/aming-bar/api/brews/manual", {"source": "manual", "duration_s": 120, "final_g": 200}),
                    (f"/s/aming-bar/api/brews/{sp_brew['id']}", {"notes": "hack"}),
                    (f"/s/aming-bar/api/brews/{sp_brew['id']}/delete", {}),
                    ("/s/aming-bar/api/beans", {"name": "偷加豆"}),
                    ("/s/aming-bar/api/latte", {"image_data": TINY_PNG}),
                    (f"/s/aming-bar/api/latte/{sp_latte['id']}/delete", {}),
                    ("/s/aming-bar/api/space/settings", {"title": "改名"}),
                ]:
                    st, _, _ = self._req(port, "POST", path, payload, headers=friend_b)
                    self.assertEqual(st, 403, f"Expected 403 for friend POST {path}, got {st}")

                # Friend B CAN delete own comment
                st, _, _ = self._req(port, "POST", f"/s/aming-bar/api/brews/{sp_brew['id']}/comments/{friend_cmt_id}/delete", {}, headers=friend_b)
                self.assertEqual(st, 200)

                # Device switch: unlock with wrong passcode -> 403; right passcode -> 200 + owner cookie
                st, _, _ = self._req(port, "POST", "/s/aming-bar/api/space/unlock", {"passcode": "wrong"}, headers=friend_b)
                self.assertEqual(st, 403)
                st, unlocked, uhdrs = self._req(port, "POST", "/s/aming-bar/api/space/unlock", {"passcode": "pour2026"}, headers=friend_b)
                self.assertEqual(st, 200)
                self.assertTrue(unlocked["space"]["is_owner"])
                owner_cookie = next(c.split(";", 1)[0] for c in (uhdrs.get_all("Set-Cookie") or []) if c.startswith("bookoo_space_owner="))

                # With owner cookie, Friend B's device can now update space settings!
                st, upd, _ = self._req(port, "POST", "/s/aming-bar/api/space/settings", {"title": "阿明精品吧台"}, headers={**friend_b, "Cookie": owner_cookie})
                self.assertEqual(st, 200)
                self.assertEqual(upd["space"]["title"], "阿明精品吧台")
            finally:
                srv.shutdown()
                srv.server_close()

    def test_daily_16_ai_quota_and_graceful_free_degradation(self):
        with tempfile.TemporaryDirectory() as td:
            db_path = Path(td) / "readings.sqlite3"
            srv, port = self._start(db_path, with_mock_ai=True)
            try:
                owner = {"X-Guest-Id": "e" * 32}
                st, created, _ = self._req(port, "POST", "/api/spaces", {
                    "title": "配额测试吧", "slug": "quota-bar", "passcode": "123456",
                }, headers=owner)
                self.assertEqual(st, 200)
                sid = created["space"]["id"]
                self.assertEqual(created["space"]["ai_quota"]["limit"], 16)

                # Consume 15 quota slots directly via spaces module, leaving 1 remaining
                with closing(collector.Store(db_path).connect()) as db:
                    for _ in range(15):
                        spaces.consume_space_ai_quota(db, sid)
                    q = spaces.get_ai_quota(db, sid)
                    self.assertEqual(q["used"], 15)
                    self.assertEqual(q["remaining"], 1)

                # 16th AI op via manual brew auto-review succeeds and uses the last slot
                st, brew1, _ = self._req(port, "POST", "/s/quota-bar/api/brews/manual", {
                    "source": "manual", "duration_s": 135, "final_g": 230, "dose_g": 15,
                }, headers=owner)
                self.assertEqual(st, 200)

                # Verify quota is now 16/16 (0 remaining) and personal bar has no hardware scale
                st, status_after, _ = self._req(port, "GET", "/s/quota-bar/api/status", headers=owner)
                self.assertEqual(status_after["space"]["ai_quota"]["used"], 16)
                self.assertEqual(status_after["space"]["ai_quota"]["remaining"], 0)
                self.assertFalse(status_after["has_hardware_scale"])

                # Free actions (manual brew, comment, bean, latte upload) MUST still succeed (200)!
                st, brew2, _ = self._req(port, "POST", "/s/quota-bar/api/brews/manual", {
                    "source": "web_timer", "duration_s": 140, "final_g": 240, "analyze": False,
                }, headers=owner)
                self.assertEqual(st, 200)

                # Explicit manual AI review trigger on brew2 (not inflight) now returns 429 with clear message
                st, qerr, _ = self._req(port, "POST", f"/s/quota-bar/api/brews/{brew2['id']}/review", {}, headers=owner)
                self.assertEqual(st, 429)
                self.assertIn("16", qerr["error"])

                st, _, _ = self._req(port, "POST", f"/s/quota-bar/api/brews/{brew2['id']}/comments", {"content": "免费品鉴不受影响"}, headers=owner)
                self.assertEqual(st, 200)
                st, _, _ = self._req(port, "POST", "/s/quota-bar/api/latte", {"image_data": TINY_PNG, "pattern": "爱心"}, headers=owner)
                self.assertEqual(st, 200)

                # Main bar remains unlimited (0 limit, unlimited=True)
                st, main_st, _ = self._req(port, "GET", "/api/status", headers=owner)
                self.assertTrue(main_st["space"]["ai_quota"]["unlimited"])
            finally:
                srv.shutdown()
                srv.server_close()

    def test_main_bar_optional_passcode_lock_and_unlock_flow(self):
        with tempfile.TemporaryDirectory() as tmp:
            db_path = str(Path(tmp) / "mainlock.sqlite3")
            srv = collector.make_server(
                ("127.0.0.1", 0), db_path, "t" * 40, "bookoo-s3-01",
                public_notebook=True,
            )
            port = srv.server_address[1]
            threading.Thread(target=srv.serve_forever, daemon=True).start()
            try:
                guest = {"X-Client-Id": "aaaa1111aaaa1111aaaa1111aaaa1111"}
                # Seed a bean & brew while unlocked (default fresh DB has no main passcode)
                st, b0, _ = self._req(port, "POST", "/api/beans", {"name": "格兰纳", "weight_g": 150}, headers=guest)
                self.assertEqual(st, 200)
                st, brew0, _ = self._req(port, "POST", "/api/brews/manual", {
                    "source": "manual", "duration_s": 140, "final_g": 240, "dose_g": 15, "bean_id": b0["id"], "analyze": False,
                }, headers=guest)
                self.assertEqual(st, 200)

                # Enable main-bar passcode lock directly via spaces.set_main_passcode
                with closing(collector.Store(db_path).connect()) as db:
                    spaces.set_main_passcode(db, "9876")

                # Visitor is locked for bean stock & destructive deletes, but CAN tune brew params & log cups!
                st, st_v, _ = self._req(port, "GET", "/api/status", headers=guest)
                self.assertEqual(st, 200)
                self.assertTrue(st_v["space"]["is_main"])
                self.assertTrue(st_v["space"]["has_lock"])
                self.assertFalse(st_v["space"]["is_owner"])

                # Visitor CANNOT adjust bean stock ceiling (weight_g) or delete records (403)
                st, _, _ = self._req(port, "POST", f"/api/beans/{b0['id']}", {"weight_g": 999}, headers=guest)
                self.assertEqual(st, 403)
                st, _, _ = self._req(port, "POST", f"/api/brews/{brew0['id']}/delete", {}, headers=guest)
                self.assertEqual(st, 403)

                # Visitor CAN add/activate/edit non-stock bean fields, tune brew params, upload latte, like, and comment (200)
                st, b1, _ = self._req(port, "POST", "/api/beans", {"name": "新豆子", "analyze": False}, headers=guest)
                self.assertEqual(st, 200)
                st, _, _ = self._req(port, "POST", f"/api/beans/{b1['id']}/activate", {}, headers=guest)
                self.assertEqual(st, 200)
                st, _, _ = self._req(port, "POST", f"/api/beans/{b0['id']}", {"roast_date": "2026-12-01"}, headers=guest)
                self.assertEqual(st, 200)
                st, tuned, _ = self._req(port, "POST", f"/api/brews/{brew0['id']}", {"dose_g": 16, "temp_c": 93, "grind_eval": "中细"}, headers=guest)
                self.assertEqual(st, 200)
                self.assertEqual(tuned["dose_g"], 16)
                st, lat0, _ = self._req(port, "POST", "/api/latte", {"image_data": TINY_PNG, "pattern": "爱心", "analyze": False}, headers=guest)
                self.assertEqual(st, 200)
                # Deleting latte art still requires owner passcode (403)
                st, _, _ = self._req(port, "POST", f"/api/latte/{lat0['id']}/delete", {}, headers=guest)
                self.assertEqual(st, 403)

                st, _, _ = self._req(port, "POST", f"/api/brews/{brew0['id']}", {"liked": True, "taste_feedback": "balanced"}, headers=guest)
                self.assertEqual(st, 200)
                st, cmt_g, _ = self._req(port, "POST", f"/api/brews/{brew0['id']}/comments", {
                    "author": "朋友", "content": "好喝", "sensory": {"radar": {"aroma": 5}},
                }, headers=guest)
                self.assertEqual(st, 200)
                # Deleting any comment on locked main bar requires owner passcode (403)
                g_cid = cmt_g["comments"][-1]["id"]
                st, _, _ = self._req(port, "POST", f"/api/brews/{brew0['id']}/comments/{g_cid}/delete", {}, headers=guest)
                self.assertEqual(st, 403)

                # Wrong passcode rejected with 403
                st, _, _ = self._req(port, "POST", "/api/space/unlock", {"passcode": "0000"}, headers=guest)
                self.assertEqual(st, 403)

                # Right passcode unlocks main bar via HttpOnly cookie and does NOT pollute my_space
                st, unl, hdrs = self._req(port, "POST", "/api/space/unlock", {"passcode": "9876"}, headers=guest)
                self.assertEqual(st, 200)
                self.assertTrue(unl["space"]["is_owner"])
                cookie_val = "; ".join(v.split(";", 1)[0] for v in hdrs.get_all("Set-Cookie", []) if "bookoo_space_owner=" in v)
                self.assertIn("bookoo_space_owner=", cookie_val)

                owner_hdrs = {**guest, "Cookie": cookie_val}
                st, st_o, _ = self._req(port, "GET", "/api/status", headers=owner_hdrs)
                self.assertTrue(st_o["space"]["is_owner"])
                self.assertIsNone(st_o["my_space"])

                # Unlocked owner can edit bean stock again
                st, b_upd, _ = self._req(port, "POST", f"/api/beans/{b0['id']}", {"weight_g": 150}, headers=owner_hdrs)
                self.assertEqual(st, 200)
                self.assertEqual(b_upd["weight_g"], 150.0)

                # Locking back revokes owner cookie cleanly
                st, lkd, lhdrs = self._req(port, "POST", "/api/space/lock", {}, headers=owner_hdrs)
                self.assertEqual(st, 200)
                self.assertFalse(lkd["space"]["is_owner"])
                self.assertTrue(any("Max-Age=0" in v for v in lhdrs.get_all("Set-Cookie", [])))
            finally:
                srv.shutdown()
                srv.server_close()

    def test_owner_x_guest_id_recovers_after_cookie_drop_and_client_error_redacts_slug(self):
        import sqlite3
        with tempfile.TemporaryDirectory() as td:
            db_path = Path(td) / "db.sqlite3"
            srv, port = self._start(db_path)
            try:
                owner_cid = "11223344556677889900aabbccddeeff"
                fresh_cookie_cid = "ffeeddccbbaa00998877665544332211"
                st, created, _ = self._req(port, "POST", "/api/spaces", {
                    "title": "小明的吧台", "slug": "ming-bar", "passcode": "pass1234",
                }, headers={"X-Guest-Id": owner_cid})
                self.assertEqual(st, 200)

                # Simulate WeChat/Safari cookie eviction: HTML visit issued a brand-new cookie,
                # while JS still sends the saved owner X-Guest-Id from localStorage.
                self.assertTrue(created.get("owner_token"))
                st, status_data, hdrs = self._req(
                    port, "GET", "/s/ming-bar/api/status",
                    headers={"Cookie": f"bookoo_guest_id={fresh_cookie_cid}", "X-Guest-Id": owner_cid},
                )
                self.assertEqual(st, 200)
                self.assertTrue(status_data["space"]["is_owner"])
                set_cookies = hdrs.get_all("Set-Cookie", [])
                self.assertTrue(any(f"bookoo_guest_id={owner_cid}" in v for v in set_cookies))
                self.assertTrue(any("bookoo_space_owner=" in v and "Max-Age=31536000" in v for v in set_cookies))

                # Second device unlocked once -> cookie dropped -> X-Space-Owner auto-recovers and heals cookie
                second_cid = "00112233445566778899aabbccddeeff"
                st, unl, _ = self._req(
                    port, "POST", "/s/ming-bar/api/space/unlock", {"passcode": "pass1234"},
                    headers={"X-Guest-Id": second_cid},
                )
                self.assertEqual(st, 200)
                owner_tok = unl.get("owner_token")
                self.assertTrue(owner_tok and ":" in owner_tok)
                st, sync_res, sync_hdrs = self._req(
                    port, "GET", "/s/ming-bar/api/sync?wait=0",
                    headers={"X-Guest-Id": second_cid, "X-Space-Owner": owner_tok},
                )
                self.assertEqual(st, 200)
                self.assertTrue(sync_res["status"]["space"]["is_owner"])
                self.assertEqual(sync_res["status"]["my_space"]["slug"], "ming-bar")
                self.assertTrue(any("bookoo_space_owner=" in v for v in sync_hdrs.get_all("Set-Cookie", [])))

                # Client error telemetry redacts personal bar slugs on the server side
                st, _, _ = self._req(port, "POST", "/s/ming-bar/api/client-error", {
                    "kind": "api_err",
                    "message": "400 /s/ming-bar/api/beans: invalid",
                    "source": "/s/ming-bar/bundle.js",
                    "path": "/coffee/s/ming-bar/",
                }, headers={"X-Guest-Id": owner_cid})
                self.assertEqual(st, 200)
                with closing(sqlite3.connect(db_path)) as db:
                    db.row_factory = sqlite3.Row
                    row = db.execute("SELECT message, source, path FROM client_errors ORDER BY id DESC LIMIT 1").fetchone()
                self.assertNotIn("ming-bar", row["message"])
                self.assertNotIn("ming-bar", row["source"])
                self.assertNotIn("ming-bar", row["path"])
                self.assertIn("/s/[bar]", row["path"])

                # Verify frontend reserved slug parity & HTML mobile keyboard attributes
                space_js = (Path(__file__).resolve().parents[1] / "server" / "web" / "space_ui.js").read_text("utf-8")
                for reserved in spaces.RESERVED_SLUGS:
                    self.assertIn(f"'{reserved}'", space_js)
                index_html = (Path(__file__).resolve().parents[1] / "server" / "web" / "index.html").read_text("utf-8")
                self.assertIn('id="sp-title" type="text" minlength="2"', index_html)
                self.assertIn('autocapitalize="none" autocorrect="off" spellcheck="false"', index_html)

                # Featured main-bar beans can be listed & imported straight from an empty personal bar
                st, main_b, _ = self._req(port, "POST", "/api/beans", {"name": "埃塞 耶加雪菲", "weight_g": 200, "analyze": False})
                self.assertEqual(st, 200)
                st, feat, _ = self._req(port, "GET", "/s/ming-bar/api/shared-beans/featured", headers={"X-Guest-Id": owner_cid})
                self.assertEqual(st, 200)
                self.assertEqual(len(feat["items"]), 1)
                self.assertEqual(feat["items"][0]["name"], "埃塞 耶加雪菲")
                code = feat["items"][0]["shared_code"]
                st, imp, _ = self._req(port, "POST", "/s/ming-bar/api/beans/import", {"shared_code": code}, headers={"X-Guest-Id": owner_cid})
                self.assertEqual(st, 200)
                self.assertEqual(imp["bean"]["name"], "埃塞 耶加雪菲")

                # Shared bean hub never merges two beans from different explicit roasters
                st, rb1, _ = self._req(port, "POST", "/api/beans", {"name": "花魁日晒", "roaster": "烘焙商A", "analyze": False})
                self.assertEqual(st, 200)
                st, rb2, _ = self._req(port, "POST", "/s/ming-bar/api/beans", {"name": "花魁日晒", "roaster": "烘焙商B", "analyze": False}, headers={"X-Guest-Id": owner_cid})
                self.assertEqual(st, 200)
                st, sh1, _ = self._req(port, "POST", f"/api/beans/{rb1['id']}/share", {})
                st, sh2, _ = self._req(port, "POST", f"/s/ming-bar/api/beans/{rb2['id']}/share", {}, headers={"X-Guest-Id": owner_cid})
                self.assertEqual(st, 200)
                self.assertNotEqual(sh1["shared_code"], sh2["shared_code"])
                st, hub1, _ = self._req(port, "GET", f"/api/shared-bean/{sh1['shared_code']}")
                self.assertEqual(st, 200)
                self.assertEqual(hub1["stats"]["bar_count"], 1)

                # UX telemetry accepts drop-off events and redacts personal bar slugs
                st, _, _ = self._req(port, "POST", "/s/ming-bar/api/event", {
                    "event": "timer_abandon", "detail": "/s/ming-bar/running",
                }, headers={"X-Guest-Id": owner_cid})
                self.assertEqual(st, 200)
                with closing(sqlite3.connect(db_path)) as db:
                    db.row_factory = sqlite3.Row
                    ev = db.execute("SELECT event, detail FROM ux_events ORDER BY id DESC LIMIT 1").fetchone()
                self.assertEqual(ev["event"], "timer_abandon")
                self.assertNotIn("ming-bar", ev["detail"])
            finally:
                srv.shutdown()
                srv.server_close()


if __name__ == "__main__":
    unittest.main()
