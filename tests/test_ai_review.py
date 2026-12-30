import http.client
import json
import tempfile
import threading
import time
import unittest
from contextlib import closing
from pathlib import Path

from server.ai_review import Reviewer, build_prompt_payload, extract_pour_features, read_review
from server.collector import Store, make_server
from test_collector import frame


class AIReviewTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.path = str(Path(self.tmp.name) / "ai.sqlite3")
        self.seq = 0

    def tearDown(self):
        self.tmp.cleanup()

    def make_sample(self, timer, weight, uptime, boot="boot"):
        b = bytearray.fromhex(frame(0x0B))
        b[2:5] = timer.to_bytes(3, "big")
        b[6] = ord("-" if weight < 0 else "+")
        b[7:10] = abs(weight).to_bytes(3, "big")
        b[-1] = 0
        for x in b[:-1]:
            b[-1] ^= x
        p = {
            "device_id": "bookoo-s3-01",
            "boot_id": boot,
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

    def test_extract_pour_features_segments_bloom_and_pours(self):
        pts = []
        # Bloom: 0..10s -> 45g; pause 10..40s; 2nd pour 40..70s -> 165g; pause 70..85s; 3rd pour 85..115s -> 250g; drawdown 115..150s
        for s in range(151):
            if s <= 10:
                w = int(s * 450)
            elif s <= 40:
                w = 4500
            elif s <= 70:
                w = 4500 + int((s - 40) * 400)
            elif s <= 85:
                w = 16500
            elif s <= 115:
                w = 16500 + int((s - 85) * 283)
            else:
                w = 24990
            pts.append({"t": s * 1000, "w": w, "f": 0})
        feats = extract_pour_features(pts, {"duration_ms": 150000, "final_cg": 24990})
        self.assertEqual(feats["stats"]["pour_count"], 3)
        self.assertAlmostEqual(feats["stats"]["bloom_end_g"], 45.0, delta=6.0)
        self.assertGreaterEqual(feats["stats"]["bloom_pause_s"], 25.0)
        self.assertGreaterEqual(feats["stats"]["drawdown_tail_s"], 30.0)
        self.assertLessEqual(len(feats["trajectory"]), 26)

    def test_auto_trigger_and_manual_rate_limits_over_http(self):
        calls = []

        def fake_caller(api_key, context, model, effort):
            calls.append((model, effort, context["current_brew"]["id"]))
            return {
                "model": model,
                "effort": effort,
                "summary": "三段节奏平稳，尾段滴滤顺畅。",
                "extraction_tendency": "节奏均衡 · 甜感突出",
                "diagnosis": ["闷蒸约 45 g，总时长偏均衡，酸甜结构完整。"],
                "next_steps": ["下一杯略调细半格观察甜感。"],
                "next_recipe": {
                    "focus": "研磨略调细半格",
                    "params": "15g 粉 · 240g 水 · 92°C",
                    "steps": ["0:00 闷蒸至 40g 停 35s", "0:35 二段至 150g", "1:15 三段至 240g"],
                },
                "taste_adjustments": {
                    "if_sour_or_weak": "调细半格或水温加 2 度。",
                    "if_bitter_or_astringent": "调粗半格并放柔末段水流。",
                },
                "input_tokens": 500,
                "output_tokens": 300,
            }

        reviewer = Reviewer(None, api_key="sk-test-key", model="gpt-6.2-astra", effort="high",
                            caller=fake_caller, max_per_brew=2, max_per_day=3)
        server = make_server(("127.0.0.1", 0), self.path, "a" * 48, "bookoo-s3-01",
                             public_notebook=True, reviewer=reviewer)
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()

        def req(path, body=None, auth=None):
            c = http.client.HTTPConnection(*server.server_address, timeout=3)
            headers = {"Content-Type": "application/json", "X-Notebook": "1"}
            if auth:
                headers["Authorization"] = "Bearer " + auth
            c.request("GET" if body is None else "POST", path, None if body is None else json.dumps(body), headers)
            r = c.getresponse()
            res = r.status, json.loads(r.read())
            c.close()
            return res

        try:
            # 1) Short practice (<15s) must NOT auto-trigger AI review.
            for p in [self.make_sample(0, 0, 0), self.make_sample(5000, 3000, 5000), self.make_sample(5000, 3000, 7000)]:
                self.assertEqual(req("/v1/samples", p, auth="a" * 48)[0], 200)
            time.sleep(0.15)
            self.assertEqual(len(calls), 0)
            self.assertEqual(req("/api/brews/1/review", {})[0], 400)

            # 2) Real brew (>=15s, positive weight) finishes -> auto-triggers AI review once.
            for p in [
                self.make_sample(0, 0, 10000),
                self.make_sample(1000, 500, 11000),
                self.make_sample(20000, 25000, 30000),
                self.make_sample(20000, 25000, 32000),
            ]:
                self.assertEqual(req("/v1/samples", p, auth="a" * 48)[0], 200)

            deadline = time.time() + 3
            detail = None
            while time.time() < deadline:
                _, detail = req("/api/brews/2")
                if detail.get("ai_review") and detail["ai_review"]["status"] == "ready":
                    break
                time.sleep(0.05)
            self.assertEqual(len(calls), 1)
            self.assertEqual(calls[0], ("gpt-6.2-astra", "high", 2))
            self.assertEqual(detail["ai_review"]["summary"], "三段节奏平稳，尾段滴滤顺畅。")
            self.assertEqual(detail["ai_review"]["run_count"], 1)

            # 3) Manual re-review succeeds for run #2, then run #3 hits per-brew cap (429).
            self.assertEqual(req("/api/brews/2/review", {})[0], 200)
            deadline = time.time() + 3
            while time.time() < deadline:
                _, detail = req("/api/brews/2")
                if detail["ai_review"]["run_count"] == 2:
                    break
                time.sleep(0.05)
            self.assertEqual(detail["ai_review"]["run_count"], 2)
            self.assertEqual(req("/api/brews/2/review", {})[0], 429)
        finally:
            server.shutdown()
            server.server_close()
            thread.join()

    def test_error_is_recorded_cleanly_without_crashing(self):
        store = Store(self.path)
        for p in [self.make_sample(0, 0, 0), self.make_sample(20000, 25000, 20000), self.make_sample(20000, 25000, 22000)]:
            store.save(p, "bookoo-s3-01")

        def fail_caller(*args, **kwargs):
            raise RuntimeError("boom")

        reviewer = Reviewer(store, api_key="sk-test-key", caller=fail_caller)
        rv = reviewer.run_sync(1)
        self.assertEqual(rv["status"], "error")
        self.assertIn("boom", rv["error"])
        with closing(store.connect()) as db:
            self.assertEqual(read_review(db, 1)["run_count"], 0)

    def test_liked_benchmark_advisor_and_share_card(self):
        store = Store(self.path)
        from server import beans, notebook
        from server.ai_review import build_prompt_payload

        # Create a bean + two brews using it; mark brew 1 liked so brew 2 gets liked_benchmark.
        with closing(store.connect()) as db:
            bean, _ = beans.create_bean(db, self.path, {"name": "花神", "weight_g": 200, "roast_date": "2026-12-01", "active": True})
        for base in (0, 60000):
            for p in [
                self.make_sample(0, 0, base),
                self.make_sample(1000, 800, base + 1000),
                self.make_sample(20000, 24000, base + 20000),
                self.make_sample(20000, 24000, base + 22000),
            ]:
                store.save(p, "bookoo-s3-01")
        with closing(store.connect()) as db:
            notebook.annotate(db, 1, {"liked": True, "dose_g": 15, "temp_c": 92, "bean_id": bean["id"]})
            notebook.annotate(db, 2, {"dose_g": 15, "temp_c": 93, "bean_id": bean["id"]})
            notebook.add_comment(db, 2, {"author": "咖友007", "content": "柑橘明亮，尾韵干净"})
            ctx = build_prompt_payload(db, 2)
        self.assertIsNotNone(ctx["liked_benchmark"])
        self.assertEqual(ctx["liked_benchmark"]["id"], 1)
        self.assertEqual(ctx["liked_benchmark"]["temp_c"], 92)

        advisor_calls = []
        share_calls = []

        def fake_schema_caller(api_key, sys_p, user_p, name, schema, **kwargs):
            if name == "bean_advisor":
                advisor_calls.append(user_p)
                return {"pick_today": "花神", "reason": f"烘焙第 {len(advisor_calls)} 次刷新。", "leftover_plan": "余量充足，可按 15g 常规冲。"}
            share_calls.append((sys_p, user_p, schema))
            return {
                "headline": f"花神 · 明亮柑橘与干净回甘 ({len(share_calls)})",
                "consensus": "大家一致觉得这杯柑橘酸质清透。",
                "next_pot": "维持 93°C，闷蒸延长 5 秒更甜。",
                "copy_text": "分杯今日一壶：花神\n柑橘清透、尾韵干净",
                "temp_arc": [
                    {"stage": "热饮 · 65°C+", "note": "茉莉花香扬起，柑橘清亮"},
                    {"stage": "温热 · 55°C", "note": "白桃甜感舒展，口感圆润"},
                    {"stage": "放凉 · 45°C", "note": "蜂蜜余韵绵长，酸质柔和"},
                ],
            }

        reviewer = Reviewer(store, api_key="sk-test-key", caller=lambda *a, **kw: {})
        reviewer.schema_caller = fake_schema_caller
        server = make_server(("127.0.0.1", 0), self.path, "a" * 48, "bookoo-s3-01", public_notebook=True, reviewer=reviewer)
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()

        def req(path, body=None):
            c = http.client.HTTPConnection(*server.server_address, timeout=3)
            c.request("GET" if body is None else "POST", path, None if body is None else json.dumps(body),
                      {"Content-Type": "application/json", "X-Notebook": "1"})
            r = c.getresponse()
            res = r.status, json.loads(r.read())
            c.close()
            return res

        try:
            code, adv = req("/api/beans/advisor", {})
            self.assertEqual(code, 200)
            self.assertEqual(adv["pick_today"], "花神")

            code, card = req("/api/brews/2/share-card", {})
            self.assertEqual(code, 200)
            self.assertIn("花神", card["headline"])
            self.assertEqual(len(card["temp_arc"]), 3)
            self.assertEqual(card["temp_arc"][0]["stage"], "热饮 · 65°C+")
            sys_p, user_p, used_schema = share_calls[0]
            self.assertIn("temp_arc", used_schema["properties"])
            self.assertIn("14", user_p)
            self.assertIn("禁止 emoji", user_p)
            self.assertIn("正向风味", user_p)
            self.assertIn("严禁", sys_p)

            # Verify share_card persists across bootstrap and brew annotation POST (?compact=1).
            code, boot = req("/api/bootstrap")
            self.assertEqual(code, 200)
            self.assertEqual(boot["advisor"]["pick_today"], "花神")
            self.assertEqual(boot["detail"]["share_card"]["headline"], card["headline"])

            # Same-day reads must not schedule a new recommendation, including a full sync.
            for path in ("/api/beans/advisor", "/api/sync", "/api/bootstrap"):
                self.assertEqual(req(path)[0], 200)
            self.assertEqual(len(advisor_calls), 1)

            code, updated = req("/api/brews/2?compact=1", {"liked": True})
            self.assertEqual(code, 200)
            self.assertIn("points_packed", updated)
            self.assertEqual(updated["share_card"]["headline"], card["headline"])

            # Updating brew dose_g auto-refreshes bean_advisor in the background without manual click.
            before_calls = len(advisor_calls)
            code, _ = req("/api/brews/2?compact=1", {"dose_g": 18})
            self.assertEqual(code, 200)
            for _ in range(40):
                if len(advisor_calls) > before_calls:
                    break
                time.sleep(0.05)
            self.assertGreater(len(advisor_calls), before_calls)

            # Adding a comment auto-prewarms share_card in the background so Share opens instantly.
            before_share = len(share_calls)
            code, _ = req("/api/brews/2/comments?compact=1", {"author": "咖友008", "content": "冷后更甜"})
            self.assertEqual(code, 200)
            detail2 = {}
            for _ in range(60):
                code, detail2 = req("/api/brews/2?compact=1")
                self.assertEqual(code, 200)
                if len(share_calls) > before_share and f"({len(share_calls)})" in (detail2.get("share_card") or {}).get("headline", ""):
                    break
                time.sleep(0.05)
            self.assertGreater(len(share_calls), before_share)
            self.assertIn(f"({len(share_calls)})", detail2["share_card"]["headline"])
        finally:
            server.shutdown()
            server.server_close()
            thread.join()

    def test_share_card_temp_arc_schema_and_legacy_cache(self):
        from server import beans, notebook
        from server.ai_review import SHARE_SCHEMA, generate_share_card, read_kv, write_kv

        # Validate SHARE_SCHEMA includes temp_arc with stage and note fields
        self.assertIn("temp_arc", SHARE_SCHEMA["properties"])
        self.assertIn("temp_arc", SHARE_SCHEMA["required"])
        arc_schema = SHARE_SCHEMA["properties"]["temp_arc"]
        self.assertEqual(arc_schema["type"], "array")
        item_schema = arc_schema["items"]
        self.assertEqual(item_schema["type"], "object")
        self.assertEqual(set(item_schema["required"]), {"stage", "note"})
        self.assertFalse(item_schema["additionalProperties"])

        store = Store(self.path)
        with closing(store.connect()) as db:
            bean, _ = beans.create_bean(
                db, self.path,
                {"name": "花神", "origin": "危地马拉", "process": "水洗", "roast_level": "浅烘", "notes": "茉莉、白桃、柑橘", "weight_g": 200, "active": True},
            )
        for p in [
            self.make_sample(0, 0, 0),
            self.make_sample(1000, 800, 1000),
            self.make_sample(20000, 24000, 20000),
            self.make_sample(20000, 24000, 22000),
        ]:
            store.save(p, "bookoo-s3-01")
        with closing(store.connect()) as db:
            notebook.annotate(db, 1, {"dose_g": 15, "temp_c": 92, "bean_id": bean["id"]})
            notebook.add_comment(db, 1, {"author": "林深", "content": "入口干净，甜感很稳"})
            # Legacy cached share_card without temp_arc must remain readable
            write_kv(db, "share_card:1", {
                "headline": "花神 · 干净甜润",
                "consensus": "柑橘与白桃风味清晰。",
                "next_pot": "维持当前 92°C。",
                "copy_text": "花神手冲记录",
            })
            legacy = read_kv(db, "share_card:1")
            self.assertEqual(legacy["headline"], "花神 · 干净甜润")
            self.assertNotIn("temp_arc", legacy)

        # New generate_share_card with temp_arc + positive-only prompt rules
        captured = {}

        def with_arc_caller(api_key, sys_p, user_p, name, schema, **kwargs):
            captured["sys_p"] = sys_p
            captured["user_p"] = user_p
            captured["schema"] = schema
            return {
                "headline": "花神 · 清亮花果香",
                "consensus": "白桃甜感与柑橘酸质平衡。",
                "next_pot": "保持 92°C 绕圈注水。",
                "copy_text": "花神今日共饮\n清亮花果香",
                "temp_arc": [
                    {"stage": "热饮 · 65°C+", "note": "茉莉花香扬起，柑橘清亮"},
                    {"stage": "温热 · 55°C", "note": "白桃甜感舒展，口感圆润"},
                    {"stage": "放凉 · 45°C", "note": "蜂蜜余韵绵长，酸质柔和"},
                ],
            }

        card = generate_share_card(store, 1, "sk-test-key", caller=with_arc_caller)
        self.assertEqual(len(card["temp_arc"]), 3)
        self.assertEqual(card["temp_arc"][1]["stage"], "温热 · 55°C")
        self.assertIn("不超过 14 个汉字", captured["user_p"])
        self.assertIn("禁止 emoji", captured["user_p"])
        self.assertIn("严禁提及任何冲煮失误", captured["user_p"])
        self.assertIn("茉莉、白桃、柑橘", captured["user_p"])

        # Backward-compatible caller omitting temp_arc still succeeds without crashing
        def without_arc_caller(api_key, sys_p, user_p, name, schema, **kwargs):
            return {
                "headline": "花神 · 经典版",
                "consensus": "干净甜润。",
                "next_pot": "保持不变。",
                "copy_text": "花神经典分享",
            }

        card_legacy_out = generate_share_card(store, 1, "sk-test-key", caller=without_arc_caller)
        self.assertEqual(card_legacy_out["headline"], "花神 · 经典版")
        self.assertNotIn("temp_arc", card_legacy_out)

    def test_comment_triggers_auto_coach_reply_and_evolves_shared_bean_recipe(self):
        from server import beans, notebook
        from server.comment_coach import CommentCoach

        store = Store(self.path)
        with closing(store.connect()) as db:
            bean, _ = beans.create_bean(db, self.path, {"name": "花神", "weight_g": 200, "active": True})
        for p in [
            self.make_sample(0, 0, 0),
            self.make_sample(1000, 800, 1000),
            self.make_sample(20000, 24000, 20000),
            self.make_sample(20000, 24000, 22000),
        ]:
            store.save(p, "bookoo-s3-01")
        with closing(store.connect()) as db:
            notebook.annotate(db, 1, {"bean_id": bean["id"], "dose_g": 15, "temp_c": 91})

        def fake_coach(api_key, payload, image_bytes=None, image_mime=None, **kwargs):
            return {
                "reply": "这次 91°C 偏温和加上总时长偏短，前段酸感会略显尖锐。下一杯直接把水温拉到 93°C、闷蒸延长到 40 秒，甜感马上就能出来。",
                "is_coffee_bed": False,
                "guide_caption": "",
                "guide_edit_prompt": "",
                "should_update_bean_recipe": True,
                "evolution_note": "结合咖友227 偏酸反馈：水温升至 93°C，闷蒸延至 40s",
                "evolved_recipe": {
                    "dose_g": 15, "water_g": 240, "ratio": "1 : 16", "temp_c": "93°C",
                    "grind": "常规中细", "target_time": "2:20 - 2:35",
                    "steps": ["0:00 闷蒸 42g 停至 0:40", "0:40 绕圈注至 150g", "1:20 中心慢注至 240g"],
                    "tip": "93°C 配 40 秒闷蒸，把花神前段尖酸化成柑橘甜。",
                },
            }

        def fake_triage(api_key, content, image_bytes=None, image_mime=None, **kwargs):
            return {"is_coffee_bed": False, "needs_pour_guide": False, "has_taste_feedback": True}

        coach = CommentCoach(None, api_key="sk-test-key", triage_caller=fake_triage, caller=fake_coach)
        server = make_server(("127.0.0.1", 0), self.path, "a" * 48, "bookoo-s3-01",
                             public_notebook=True, comment_coach=coach)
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
            code, detail = req("/api/brews/1/comments?compact=1", {"author": "咖友227", "content": "入口有点偏酸，尾韵不够甜"})
            self.assertEqual(code, 200)
            self.assertEqual(len(detail["comments"]), 1)

            deadline = time.time() + 3
            while time.time() < deadline:
                _, detail = req("/api/brews/1?compact=1")
                if detail["comments"][0]["ai_reply_status"] == "ready":
                    break
                time.sleep(0.05)

            c0 = detail["comments"][0]
            self.assertEqual(c0["ai_reply_status"], "ready")
            self.assertIn("93°C", c0["ai_reply"])
            self.assertEqual(c0["guide_status"], "idle")

            # Shared bean recipe in Bean Library evolved automatically for all users!
            _, bean_now = req(f"/api/beans/{bean['id']}")
            self.assertEqual(bean_now["recipe"]["temp_c"], "93°C")
            self.assertIn("93°C", bean_now["recipe_note"])
        finally:
            server.shutdown()
            server.server_close()
            thread.join()

    def test_comment_bed_photo_draws_pour_direction_guide_and_skips_non_bed(self):
        import base64
        from server.comment_coach import CommentCoach

        tiny_png = base64.b64decode(
            "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=="
        )
        tiny_url = "data:image/png;base64," + base64.b64encode(tiny_png).decode("ascii")
        fake_webp = b"RIFF\x20\x00\x00\x00WEBPVP8 " + b"\x00" * 24

        store = Store(self.path)
        for p in [self.make_sample(0, 0, 0), self.make_sample(20000, 24000, 20000), self.make_sample(20000, 24000, 22000)]:
            store.save(p, "bookoo-s3-01")

        edits = []
        seen_vision = []

        def fake_triage(api_key, content, image_bytes=None, image_mime=None, **kwargs):
            if "非粉层" in content:
                return {"is_coffee_bed": False, "needs_pour_guide": False, "has_taste_feedback": True}
            if "平整干净" in content:
                return {"is_coffee_bed": True, "needs_pour_guide": False, "wall_grounds_side": "none", "bed_shape": "flat_even", "surface_fines": "clean", "has_taste_feedback": True}
            return {"is_coffee_bed": True, "needs_pour_guide": True, "wall_grounds_side": "left", "bed_shape": "sloped", "surface_fines": "light_fines", "has_taste_feedback": True}

        def fake_vision(api_key, payload, image_bytes=None, image_mime=None, **kwargs):
            seen_vision.append((payload["new_comment"]["content"], image_bytes is not None))
            triage = payload.get("triage") or {}
            is_bed = bool(triage.get("needs_pour_guide"))
            return {
                "reply": "左侧滤纸挂壁偏高，下一杯缩小绕圈半径贴近中心稳流。" if is_bed else "这杯状态很干净。",
                "is_coffee_bed": is_bed,
                "grind_assessment": "偏细 · 表层细粉偏多" if is_bed else "",
                "guide_caption": "避开左侧高挂壁 · 内圈螺旋注水示意" if is_bed else "",
                "guide_edit_prompt": "Overlay green inner spiral arrows on this coffee bed photo." if is_bed else "",
                "should_update_bean_recipe": False,
                "evolution_note": "",
                "evolved_recipe": {
                    "dose_g": 15, "water_g": 240, "ratio": "1:16", "temp_c": "92°C",
                    "grind": "常规中细", "target_time": "2:20", "steps": [], "tip": "",
                },
            }

        def fake_edit(api_key, img_bytes, img_mime, prompt, **kwargs):
            edits.append((img_mime, "spiral" in prompt))
            return fake_webp, "webp"

        coach = CommentCoach(None, api_key="sk-test-key", triage_caller=fake_triage, caller=fake_vision, edit_caller=fake_edit)
        server = make_server(("127.0.0.1", 0), self.path, "a" * 48, "bookoo-s3-01",
                             public_notebook=True, comment_coach=coach)
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()

        def req(path, body=None, raw_resp=False, auth=None):
            c = http.client.HTTPConnection(*server.server_address, timeout=3)
            hdrs = {"Content-Type": "application/json", "X-Notebook": "1"}
            if auth:
                hdrs["Authorization"] = "Bearer " + auth
            c.request("GET" if body is None else "POST", path, None if body is None else json.dumps(body), hdrs)
            r = c.getresponse()
            data = r.read()
            c.close()
            return r.status, (data if raw_resp else json.loads(data))

        try:
            # 1) Flawed coffee-bed photo: triage triggers Layer 2 vision + pour-direction guide.
            code, detail = req("/api/brews/1/comments?compact=1", {"author": "咖友008", "content": "", "image_data": tiny_url})
            self.assertEqual(code, 200)
            cid1 = detail["comments"][0]["id"]
            deadline = time.time() + 3
            while time.time() < deadline:
                _, detail = req("/api/brews/1?compact=1")
                if detail["comments"][0]["guide_status"] == "ready":
                    break
                time.sleep(0.05)
            c1 = detail["comments"][0]
            self.assertEqual((c1["has_image"], c1["has_guide"], c1["guide_status"]), (True, True, "ready"))
            self.assertEqual(c1["grind_eval"], "偏细 · 表层细粉偏多")
            self.assertEqual(detail["grind_eval"], "偏细 · 表层细粉偏多")
            self.assertEqual(detail["grind_source"], "bed_photo")
            with closing(store.connect()) as db:
                self.assertEqual(build_prompt_payload(db, 1)["current_brew"]["grind_eval"], "偏细 · 表层细粉偏多")
            self.assertEqual(req(f"/api/comments/{cid1}/image", raw_resp=True), (200, tiny_png))
            self.assertEqual(req(f"/api/comments/{cid1}/guide", raw_resp=True), (200, fake_webp))

            # 2) Non-coffee-bed photo: Layer 1 blocks BOTH Layer 2 image tokens and image edit!
            code, _ = req("/api/brews/1/comments?compact=1", {"author": "咖友009", "content": "非粉层成品杯照", "image_data": tiny_url})
            self.assertEqual(code, 200)
            # 3) Flat clean coffee bed: Layer 1 confirms good bed, skips expensive image edit!
            code, _ = req("/api/brews/1/comments?compact=1", {"author": "咖友010", "content": "平整干净粉床", "image_data": tiny_url})
            self.assertEqual(code, 200)
            deadline = time.time() + 3
            while time.time() < deadline:
                _, detail = req("/api/brews/1?compact=1")
                if len(detail["comments"]) == 3 and all(c["ai_reply_status"] == "ready" for c in detail["comments"]):
                    break
                time.sleep(0.05)
            self.assertEqual(detail["comments"][1]["guide_status"], "idle")
            self.assertEqual(detail["comments"][2]["guide_status"], "idle")
            self.assertEqual(len(edits), 1)
            # All uploaded photos (including dripper/equipment/clean bed) reach Leon vision, while image edit stays gated to flawed beds.
            vision_map = dict(seen_vision)
            self.assertTrue(vision_map["（仅上传了冲煮相关照片）"])
            self.assertTrue(vision_map["非粉层成品杯照"])
            self.assertTrue(vision_map["平整干净粉床"])

            # 4) Usage ledger logged every step and /api/usage requires admin Bearer auth.
            from server import usage_ledger
            self.assertAlmostEqual(usage_ledger.compute_cost_usd("gpt-6-luna", input_tokens=1_000_000, output_tokens=0), 0.10)
            self.assertAlmostEqual(usage_ledger.compute_cost_usd("gpt-6.2-sol", input_tokens=500_000, output_tokens=100_000), 2.00)
            self.assertAlmostEqual(usage_ledger.compute_cost_usd("gpt-image-2.6-sunburst", input_tokens=100, image_input_tokens=1000, image_output_tokens=1500), 0.0535, places=4)
            self.assertEqual(req("/api/usage")[0], 401)
            code, ledger = req("/api/usage", auth="a" * 48)
            self.assertEqual(code, 200)
            feats = {r["feature"]: r["calls"] for r in ledger["by_feature"]}
            self.assertEqual(feats.get("comment_triage"), 3)
            self.assertEqual(feats.get("comment_reply"), 3)
            self.assertEqual(feats.get("bed_guide_draw"), 1)
            self.assertTrue((Path(self.path).parent / "ai_usage.jsonl").is_file())
        finally:
            server.shutdown()
            server.server_close()
            thread.join()

    def test_gemini_neon_high_review_and_google_billing(self):
        from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
        from server import ai_review, usage_ledger

        captured = {}

        class FakeGemini(BaseHTTPRequestHandler):
            def do_POST(self):
                length = int(self.headers.get("Content-Length", "0"))
                captured["path"] = self.path
                captured["body"] = json.loads(self.rfile.read(length).decode("utf-8"))
                out_json = {
                    "summary": "这壶节奏稍微偏急，下杯放慢水流会更甜。",
                    "extraction_tendency": "水流偏急 · 易偏薄",
                    "diagnosis": ["闷蒸完那一段水倒得有点猛，粉床容易被冲出通道。"],
                    "next_recipe": {
                        "focus": "先把两段主注稳稳放慢下来",
                        "params": "20g粉，300g水，92°C，轻柔绕小圈。",
                        "steps": [
                            "0:00 轻淋 60g 闷蒸到 0:40",
                            "0:40 绕小圈慢注到 180g，1:10 停水歇 15 秒",
                            "1:25 轻推到 300g，2:40 左右自然滤完",
                        ],
                        "timeline": [
                            {"label": "闷蒸", "start_s": 0, "pour_end_s": 15, "hold_end_s": 40, "target_g": 60, "flow_gps": 4.0, "style": "center_spiral"},
                            {"label": "二段", "start_s": 40, "pour_end_s": 70, "hold_end_s": 85, "target_g": 180, "flow_gps": 4.0, "style": "tight_spiral"},
                            {"label": "三段", "start_s": 85, "pour_end_s": 115, "hold_end_s": 160, "target_g": 300, "flow_gps": 4.0, "style": "gentle_pour"},
                        ],
                    },
                    "taste_adjustments": {
                        "if_sour_or_weak": "要是还觉得单薄偏酸，下杯直接把水温拉高两度。",
                        "if_bitter_or_astringent": "要是尾段发涩，下杯把最后一段水流再放轻一点。",
                    },
                }
                resp = {
                    "modelVersion": "gemini-4-neon",
                    "candidates": [{
                        "content": {
                            "parts": [
                                {"thought": True, "text": "internal reasoning"},
                                {"text": json.dumps(out_json, ensure_ascii=False)},
                            ]
                        }
                    }],
                    "usageMetadata": {
                        "promptTokenCount": 2000,
                        "cachedContentTokenCount": 0,
                        "candidatesTokenCount": 400,
                        "thoughtsTokenCount": 1600,
                    },
                }
                raw = json.dumps(resp).encode("utf-8")
                self.send_response(200)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(raw)))
                self.end_headers()
                self.wfile.write(raw)

            def log_message(self, *args):
                pass

        srv = ThreadingHTTPServer(("127.0.0.1", 0), FakeGemini)
        t = threading.Thread(target=srv.serve_forever, daemon=True)
        t.start()
        try:
            host, port = srv.server_address
            res = ai_review.call_gemini_review(
                "AQ-test-key",
                {"brew": {"id": 1}},
                model="gemini-4-neon",
                effort="high",
                endpoint_tpl=f"http://{host}:{port}/v1beta/models/{{model}}:generateContent",
            )
            self.assertIn("models/gemini-4-neon:generateContent?key=AQ-test-key", captured["path"])
            gcfg = captured["body"]["generationConfig"]
            self.assertEqual(gcfg["thinkingConfig"]["thinkingLevel"], "HIGH")
            self.assertEqual(gcfg["responseMimeType"], "application/json")
            self.assertEqual(res["model"], "gemini-4-neon")
            self.assertEqual(res["input_tokens"], 2000)
            self.assertEqual(res["output_tokens"], 2000)  # 400 candidates + 1600 thoughts
            # Exact Google pricing: 2000 * $3/1M + 2000 * $15/1M = $0.006 + $0.030 = $0.036
            self.assertAlmostEqual(
                usage_ledger.compute_cost_usd("gemini-4-neon", input_tokens=2000, output_tokens=2000),
                0.036,
                places=6,
            )

            # Verify Reviewer uses gemini_api_key for main review and logs provider='google'
            store = Store(self.path)
            store.save(self.make_sample(1000, 3000, 1000, boot="g1"), "bookoo-s3-01")
            store.save(self.make_sample(120000, 26000, 120000, boot="g1"), "bookoo-s3-01")
            store.save(self.make_sample(120000, 26000, 121000, boot="g1"), "bookoo-s3-01")
            store.save(self.make_sample(0, 0, 125000, boot="g1"), "bookoo-s3-01")
            seen = {}
            def fake_main(key, ctx, model="gemini-4-neon", effort="high"):
                seen["key"] = key
                seen["model"] = model
                seen["effort"] = effort
                return res
            rev = ai_review.Reviewer(
                store, api_key="sk-openai", gemini_api_key="AQ-gemini-real",
                model="gemini-4-neon", effort="high", caller=fake_main,
            )
            self.assertTrue(rev.uses_gemini)
            self.assertTrue(rev.enabled)
            final = rev.run_sync(1)
            self.assertEqual(seen, {"key": "AQ-gemini-real", "model": "gemini-4-neon", "effort": "high"})
            self.assertEqual(final["status"], "ready")
            self.assertEqual(final["model"], "gemini-4-neon")
            with closing(store.connect()) as db:
                row = db.execute("SELECT provider, model, cost_usd FROM ai_usage_log ORDER BY id DESC LIMIT 1").fetchone()
                self.assertEqual(row["provider"], "google")
                self.assertEqual(row["model"], "gemini-4-neon")
                self.assertAlmostEqual(row["cost_usd"], 0.036, places=6)
        finally:
            srv.shutdown()
            srv.server_close()
            t.join()

    def test_comment_coach_multi_turn_memory_and_gemini_leon_persona(self):
        from server import ai_review, comment_coach, notebook
        # Both main coach and comment coach share the exact same Leon persona prefix
        self.assertTrue(ai_review.SYSTEM_PROMPT.startswith(ai_review.LEON_PERSONA))
        self.assertTrue(comment_coach.COMMENT_COACH_SYSTEM.startswith(ai_review.LEON_PERSONA))

        store = Store(self.path)
        store.save(self.make_sample(1000, 3000, 1000, boot="c1"), "bookoo-s3-01")
        store.save(self.make_sample(120000, 26000, 120000, boot="c1"), "bookoo-s3-01")
        store.save(self.make_sample(0, 0, 125000, boot="c1"), "bookoo-s3-01")
        # Seed Leon's main review on brew 1
        with closing(store.connect()) as db:
            with db:
                db.execute(
                    """INSERT INTO brew_reviews(brew_id, status, model, effort, summary, diagnosis_json, next_steps_json, coaching_json, run_count, updated_ms)
                       VALUES (1, 'ready', 'gemini-4-neon', 'high', '水流偏急喝着偏淡', '["冲太快"]', '["放慢水流"]', ?, 1, 1000)""",
                    (json.dumps({"next_recipe": {"focus": "把主注放慢到4克每秒", "params": "20g粉300g水92度"}}, ensure_ascii=False),),
                )

        seen_payloads = []
        def fake_triage(api_key, content, image_bytes=None, image_mime=None, model=""):
            return {"is_spam": False, "has_taste_feedback": True, "taste_tag": "weak", "is_coffee_bed": False, "needs_pour_guide": False, "reason": "ok"}

        def fake_reply(key, payload, image_bytes=None, image_mime=None, model=""):
            seen_payloads.append((key, model, payload))
            turn = len(seen_payloads)
            return {
                "reply": f"Leon 第{turn}轮回复：别慌，咱们一步步来。" if turn == 1 else "Leon 第2轮续聊：94度不会太苦，只要水流放轻就行。",
                "is_coffee_bed": False, "guide_caption": "", "guide_edit_prompt": "",
                "should_update_bean_recipe": False, "evolution_note": "",
                "evolved_recipe": {"dose_g": 20, "water_g": 300, "ratio": "1:15", "temp_c": "92", "grind": "中细", "target_time": "2:35", "steps": ["闷蒸"], "tip": "慢注"},
            }

        coach = comment_coach.CommentCoach(
            store, api_key="sk-openai", gemini_api_key="AQ-gemini-chat",
            model="gemini-4-neon", triage_caller=fake_triage, caller=fake_reply,
        )
        self.assertTrue(coach.uses_gemini)
        with closing(store.connect()) as db:
            c1 = notebook.add_comment(db, 1, {"author": "阿泽", "content": "喝着确实偏淡"}, db_path=self.path)
        coach.schedule(1, c1["id"])
        deadline = time.time() + 3
        while time.time() < deadline:
            with closing(store.connect()) as db:
                row = db.execute("SELECT ai_reply_status FROM brew_comments WHERE id=?", (c1["id"],)).fetchone()
                if row["ai_reply_status"] == "ready":
                    break
            time.sleep(0.05)

        # Follow-up question from user INSIDE c1's thread (parent_id=c1.id)
        with closing(store.connect()) as db:
            c2 = notebook.add_comment(db, 1, {"parent_id": c1["id"], "author": "阿泽", "content": "那水温提到94度会不会太苦？"}, db_path=self.path)
            # Replying to a child comment flattens cleanly to root parent_id=c1.id
            c3 = notebook.add_comment(db, 1, {"parent_id": c2["id"], "author": "小雅", "content": "我也想问这个！"}, db_path=self.path)
        self.assertEqual(c2["parent_id"], c1["id"])
        self.assertEqual(c3["parent_id"], c1["id"])
        coach.schedule(1, c2["id"])
        deadline = time.time() + 3
        while time.time() < deadline:
            with closing(store.connect()) as db:
                row = db.execute("SELECT ai_reply_status, ai_reply FROM brew_comments WHERE id=?", (c2["id"],)).fetchone()
                if row["ai_reply_status"] == "ready":
                    break
            time.sleep(0.05)

        self.assertEqual(len(seen_payloads), 2)
        key2, model2, p2 = seen_payloads[1]
        self.assertEqual(key2, "AQ-gemini-chat")
        self.assertEqual(model2, "gemini-4-neon")
        self.assertTrue(p2["new_comment"]["in_thread"])
        self.assertEqual(p2["leon_main_review"]["next_focus"], "把主注放慢到4克每秒")
        self.assertEqual(len(p2["prior_dialogue"]), 1)
        self.assertEqual(p2["prior_dialogue"][0]["said"], "喝着确实偏淡")
        self.assertIn("Leon 第1轮回复", p2["prior_dialogue"][0]["leon_replied"])
        with closing(store.connect()) as db:
            listed = notebook.list_comments(db, 1)
        self.assertEqual([c["parent_id"] for c in listed], [None, c1["id"], c1["id"]])

        # Deleting a single child reply leaves parent + other child intact; deleting root cascades to children
        with closing(store.connect()) as db:
            v_before = notebook.overview(db)["versions"]["brews"]
            self.assertEqual(notebook.delete_comment(db, 1, c3["id"], db_path=self.path), 1)
            v_after_child = notebook.overview(db)["versions"]["brews"]
            self.assertNotEqual(v_before, v_after_child)
            self.assertEqual([c["id"] for c in notebook.list_comments(db, 1)], [c1["id"], c2["id"]])
            self.assertEqual(notebook.delete_comment(db, 1, c1["id"], db_path=self.path), 2)
            self.assertEqual(notebook.list_comments(db, 1), [])

    def test_multi_stage_ten_pour_timeline_preserved(self):
        from server import ai_review
        ten_tl = [
            {
                "label": f"第{i + 1}段",
                "start_s": i * 20,
                "pour_end_s": i * 20 + 6,
                "hold_end_s": (i + 1) * 20 if i < 9 else 210,
                "target_g": (i + 1) * 30,
                "flow_gps": 5.0,
                "style": "center_spiral" if i == 0 else ("center_steady" if i >= 7 else "tight_spiral"),
            }
            for i in range(10)
        ]
        raw = {
            "summary": "十段节奏很规整，只把中后段水流压柔一点，花香和甜感会干净不少。",
            "extraction_tendency": "十段稳节奏 · 水流略急",
            "diagnosis": ["后三段水流冲到接近七克每秒，细粉容易被搅起发涩。"],
            "next_recipe": {
                "focus": "保持十段法不变，把每段水流压慢到柔和五克每秒。",
                "params": "20g 粉 · 300g 水 · 十段法 · 92°C · 柔水低壶嘴",
                "steps": [
                    "第1段（0:00）柔水绕圈给到30克润湿，停水14秒充分排气。",
                    "第2–7段（0:20起）每20秒压低壶嘴各注30克至210克，别急着冲太猛。",
                    "第8–10段（2:20起）改中心细流每段30克至300克，大概3分30秒自然滴完。",
                ],
                "timeline": ten_tl,
            },
            "taste_adjustments": {
                "if_sour_or_weak": "把水温提两度到94度，或者后三段间隔多停三秒。",
                "if_bitter_or_astringent": "水温降两度到90度，后段只走中心细流少搅动。",
            },
        }
        norm = ai_review._normalize_review_payload(raw, model_used="gemini-4-neon", effort="high", usage={})
        self.assertEqual(len(norm["next_recipe"]["timeline"]), 10)
        self.assertEqual(norm["next_recipe"]["timeline"][-1]["target_g"], 300.0)
        self.assertEqual(len(norm["next_recipe"]["steps"]), 3)
        self.assertIn("尊重用户的冲煮流派与段数", ai_review.SYSTEM_PROMPT)
        self.assertEqual(ai_review.MAX_RUNS_PER_DAY, 0)
        self.assertEqual(ai_review.MAX_RUNS_PER_BREW, 0)

    def test_gemini_comment_diagnosis_retries_truncated_json(self):
        from unittest import mock
        from server import cache_media, comment_coach

        calls = []
        valid_obj = {
            "reply": "粉床整体偏粗，下杯略调细半格。",
            "is_coffee_bed": True,
            "grind_assessment": "中粗 · 颗粒略散",
            "guide_caption": "收窄绕圈稳流注水",
            "guide_edit_prompt": "Overlay minimal green spiral arrows.",
            "should_update_bean_recipe": False,
            "evolution_note": "",
            "evolved_recipe": {
                "dose_g": 20, "water_g": 300, "ratio": "1:15", "temp_c": "92°C",
                "grind": "中细", "target_time": "2:30", "steps": [], "tip": "",
            },
        }

        def fake_post(url, body, headers=None, timeout=90, ensure_ascii=False):
            calls.append(body)
            if len(calls) == 1:
                return {"candidates": [{"content": {"parts": [{"text": '{"reply": "truncated...'}]}}]}
            return {
                "modelVersion": "gemini-3-flash-preview",
                "candidates": [{"content": {"parts": [{"text": json.dumps(valid_obj, ensure_ascii=False)}]}}],
            }

        with mock.patch.object(cache_media, "https_post_json", side_effect=fake_post):
            res = comment_coach.call_gemini_comment_diagnosis(
                "fake-key",
                {"new_comment": {"content": "看粉床"}},
                image_bytes=b"\xff\xd8\xff\xd9",
                image_mime="image/jpeg",
            )
        self.assertEqual(len(calls), 2)
        self.assertGreaterEqual(calls[0]["generationConfig"]["maxOutputTokens"], 8192)
        self.assertEqual(calls[0]["generationConfig"]["thinkingConfig"]["thinkingLevel"], "MEDIUM")
        self.assertEqual(calls[1]["generationConfig"]["thinkingConfig"]["thinkingLevel"], "LOW")
        self.assertEqual(res["grind_assessment"], "中粗 · 颗粒略散")

    def test_comment_coach_auto_requeues_transient_failure_silently(self):
        from server import comment_coach, notebook
        store = Store(self.path)
        for p in [self.make_sample(1000, 3000, 1000, boot="r1"), self.make_sample(20000, 18000, 20000, boot="r1"), self.make_sample(0, 0, 22000, boot="r1")]:
            store.save(p, "bookoo-s3-01")
        with closing(store.connect()) as db:
            c1 = notebook.add_comment(db, 1, {"author": "Stans", "content": "偏淡"}, db_path=self.path)

        attempts = []

        def flaky_caller(api_key, payload, image_bytes=None, image_mime=None, model=None):
            attempts.append(1)
            if len(attempts) == 1:
                raise RuntimeError("temporary upstream blip")
            return {
                "reply": "自动重试后给出的建议：下一杯调细半格。",
                "is_coffee_bed": False,
                "grind_assessment": "",
                "guide_caption": "",
                "guide_edit_prompt": "",
                "should_update_bean_recipe": False,
                "evolution_note": "",
                "evolved_recipe": {
                    "dose_g": 15, "water_g": 240, "ratio": "1:16", "temp_c": "92°C",
                    "grind": "中细", "target_time": "2:15", "steps": [], "tip": "",
                },
            }

        coach = comment_coach.CommentCoach(
            store, api_key="sk-test", model="gpt-6.2-sol",
            triage_caller=lambda *a, **k: {"is_spam": False, "taste_tag": "sour_weak", "has_taste_feedback": True, "needs_pour_guide": False},
            caller=flaky_caller,
        )
        coach.retry_delays = (0.05,)
        coach.schedule(1, c1["id"])
        deadline = time.time() + 4.0
        status = ""
        reply = ""
        while time.time() < deadline:
            with closing(store.connect()) as db:
                row = db.execute("SELECT ai_reply_status, ai_reply FROM brew_comments WHERE id=?", (c1["id"],)).fetchone()
                status, reply = row["ai_reply_status"], row["ai_reply"]
            if status == "ready":
                break
            time.sleep(0.05)
        self.assertEqual(len(attempts), 2)
        self.assertEqual(status, "ready")
        self.assertIn("自动重试后给出的建议", reply)

    def test_extract_json_obj_repairs_fences_prose_and_trailing_commas(self):
        from server import comment_coach
        dirty = '好的，以下是回复：\n```json\n{"reply": "尾段降速 20%", "draw_guide": false,}\n```'
        parsed = comment_coach._extract_json_obj(dirty)
        self.assertEqual(parsed["reply"], "尾段降速 20%")
        self.assertFalse(parsed["draw_guide"])
        self.assertEqual(comment_coach._step_down_thinking("MEDIUM", 0), "MEDIUM")
        self.assertEqual(comment_coach._step_down_thinking("MEDIUM", 1), "LOW")
        self.assertEqual(comment_coach._step_down_thinking("MEDIUM", 2), "MINIMAL")


if __name__ == "__main__":
    unittest.main()
