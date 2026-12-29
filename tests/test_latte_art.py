"""Tests for latte art photo wall, Leon latte critique, anti-flattery prompts, and redesigned UI bundle."""
import base64
import http.client
import io
import json
import tempfile
import threading
import time
import unittest
from pathlib import Path

from server import ai_review, comment_coach, latte_art
from server.collector import make_server
from server.store import Store


def _sample_png_data_url() -> str:
    try:
        from PIL import Image
        im = Image.new("RGB", (480, 480), (180, 130, 88))
        buf = io.BytesIO()
        im.save(buf, format="PNG")
        raw = buf.getvalue()
    except ImportError:
        raw = (
            b"\x89PNG\r\n\x1a\n\x00\x00\x00\rIHDR\x00\x00\x00\x01\x00\x00\x00\x01"
            b"\x08\x02\x00\x00\x00\x90wS\xde\x00\x00\x00\x0cIDATx\x9cc\xf8\xcf\xc0"
            b"\x00\x00\x03\x01\x01\x00\x18\xdd\x8d\xb0\x00\x00\x00\x00IEND\xaeB`\x82"
        )
    return "data:image/png;base64," + base64.b64encode(raw).decode("ascii")


class LatteArtAndHierarchyTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.path = str(Path(self.tmp.name) / "latte.sqlite3")
        self.store = Store(self.path)

    def tearDown(self):
        self.store.close()
        self.tmp.cleanup()

    def _req(self, srv, method, path, body=None, headers=None):
        c = http.client.HTTPConnection(*srv.server_address, timeout=5)
        hdrs = {"X-Notebook": "1"}
        if body is not None:
            hdrs["Content-Type"] = "application/json"
        if headers:
            hdrs.update(headers)
        c.request(method, path, None if body is None else json.dumps(body), hdrs)
        r = c.getresponse()
        out = r.status, dict(r.getheaders()), r.read()
        c.close()
        return out

    def test_latte_wall_crud_ai_critique_media_and_sync(self):
        calls = []

        def fake_latte_caller(api_key, img_bytes, img_mime, meta, model="demo"):
            calls.append(meta)
            return {
                "detected_pattern": "三层郁金香",
                "overall_score": 77,
                "scores": {"foam": 4, "contrast": 5, "symmetry": 3, "pull_through": 3},
                "verdict": "对比清晰，但第一层前推偏短导致整体略靠后。",
                "issues": ["起白落点偏后，第一层包裹不足。", "收尾拉断略急，顶部略有偏斜。"],
                "strength": "奶泡绵密且底色对比干净。",
                "next_drill": {
                    "focus": "第一层落点前移 1 厘米再推压",
                    "milk_tip": "融合至五分半即起图，留出推奶空间。",
                    "pour_tip": "首层停半拍稳推，收尾正中抬高细切。",
                    "pattern_guide": "tulip",
                },
            }

        coach = latte_art.LatteCoach(None, api_key="sk-test", model="gpt-6.2-sol", caller=fake_latte_caller)
        srv = make_server(
            ("127.0.0.1", 0), self.path, "a" * 48, "bookoo-s3-01",
            public_notebook=True, latte_coach=coach,
        )
        th = threading.Thread(target=srv.serve_forever, daemon=True)
        th.start()
        cid_hdr = {"Cookie": "bookoo_guest_id=" + "a" * 32}
        try:
            # Reject empty image payload
            st_bad, _, _ = self._req(srv, "POST", "/api/latte", {"note": "无图"}, headers=cid_hdr)
            self.assertEqual(st_bad, 400)

            # Upload latte photo & wait for async Leon critique
            st, _, raw = self._req(
                srv, "POST", "/api/latte",
                {"image_data": _sample_png_data_url(), "pattern": "郁金香", "note": "觉得偏后"},
                headers=cid_hdr,
            )
            self.assertEqual(st, 200)
            created = json.loads(raw)
            self.assertIn(created["ai_status"], ("pending", "ready"))
            self.assertTrue(created["is_mine"])
            art_id = created["id"]

            deadline = time.time() + 4.0
            final_list = []
            while time.time() < deadline:
                _, _, lraw = self._req(srv, "GET", "/api/latte", headers=cid_hdr)
                final_list = json.loads(lraw)
                if final_list and final_list[0]["ai_status"] == "ready":
                    break
                time.sleep(0.05)

            self.assertEqual(len(calls), 1)
            self.assertEqual(final_list[0]["ai_status"], "ready")
            self.assertEqual(final_list[0]["critique"]["overall_score"], 77)
            self.assertEqual(final_list[0]["critique"]["next_drill"]["pattern_guide"], "tulip")
            self.assertIn(final_list[0]["critique"]["next_drill"]["focus_stage"], ("integrate", "pour", "cut"))
            self.assertTrue(45 <= final_list[0]["critique"]["next_drill"]["start_fill_pct"] <= 75)

            # Image endpoint + thumbnail ETag 304
            img_path = final_list[0]["image_thumb_url"].lstrip(".")
            ic, ihdrs, ibytes = self._req(srv, "GET", img_path, headers=cid_hdr)
            self.assertEqual(ic, 200)
            self.assertGreater(len(ibytes), 40)
            ic304, _, _ = self._req(srv, "GET", img_path, headers=cid_hdr | {"If-None-Match": ihdrs["ETag"]})
            self.assertEqual(ic304, 304)

            # Bootstrap & sync carry latte_arts and latte version
            bc, _, braw = self._req(srv, "GET", "/api/bootstrap", headers=cid_hdr)
            self.assertEqual(bc, 200)
            boot = json.loads(braw)
            self.assertEqual(boot["status"]["stats"]["latte"], 1)
            self.assertTrue(boot["status"]["latte_ai_enabled"])
            self.assertEqual(len(boot["latte_arts"]), 1)

            # Like toggle updates latte version & triggers /api/sync delta
            old_lv = boot["status"]["versions"]["latte"]
            lc, _, lobj = self._req(srv, "POST", f"/api/latte/{art_id}", {"liked": True}, headers=cid_hdr)
            self.assertEqual(lc, 200)
            self.assertTrue(json.loads(lobj)["liked"])

            bv = boot["status"]["versions"]["brews"]
            bnv = boot["status"]["versions"]["beans"]
            sc, _, sraw = self._req(
                srv, "GET", f"/api/sync?brews_v={bv}&beans_v={bnv}&latte_v={old_lv}", headers=cid_hdr,
            )
            self.assertEqual(sc, 200)
            sync_data = json.loads(sraw)
            self.assertFalse(sync_data["unchanged"])
            self.assertIn("latte_arts", sync_data)
            self.assertTrue(sync_data["latte_arts"][0]["liked"])

            # Delete cleans up DB and image file
            dc, _, _ = self._req(srv, "POST", f"/api/latte/{art_id}/delete", {}, headers=cid_hdr)
            self.assertEqual(dc, 200)
            ic_gone, _, _ = self._req(srv, "GET", img_path, headers=cid_hdr)
            self.assertEqual(ic_gone, 404)
        finally:
            srv.shutdown()
            srv.server_close()
            th.join()

    def test_prompts_enforce_honest_critique_and_frontend_bundle_exposes_visual_hooks(self):
        self.assertIn("严禁盲目彩虹屁", ai_review.LEON_PERSONA)
        self.assertIn("严禁只说", comment_coach.COMMENT_COACH_SYSTEM)
        self.assertIn("禁止彩虹屁", latte_art.LATTE_SYSTEM_PROMPT)

        srv = make_server(("127.0.0.1", 0), self.path, "a" * 48, "bookoo-s3-01", public_notebook=True)
        th = threading.Thread(target=srv.serve_forever, daemon=True)
        th.start()
        try:
            st, hdrs, raw = self._req(srv, "GET", "/")
            self.assertEqual(st, 200)
            html = raw.decode("utf-8")
            for needle in (
                'id="hero-svg-viz"', 'id="hero-primary-btn"', 'id="hero-taste"',
                'id="latte-view"', 'id="latte-compare"', 'id="latte-detail-backdrop"',
                'id="brew-params-card"', 'id="brew-role-bar"', 'id="temp-wheel-track"',
                'id="bean-search-input"', 'id="grind-eval"', 'id="tm-ble-panel"',
                'id="ble-connect-btn"', 'id="sp-more-fields"', 'id="empty-active-bean"', 'id="tm-param-summary-btn"',
                'id="tm-sticky-footer"', 'id="params-fold-btn"',
                'id="tm-curve-svg"', 'id="tm-curve-pane"',
                'id="grind-rail"', 'id="ble-dock-bar"', 'id="lightbox-wipe"',
                'id="phase-score-explain"', 'id="grind-bed-photo-btn"',
            ):
                self.assertIn(needle, html)
            self.assertNotIn('id="guide-strip"', html)
            self.assertNotIn('id="onboard-strip"', html)
            st_js, _, bjs = self._req(srv, "GET", "/bundle.js")
            self.assertEqual(st_js, 200)
            for sym in (
                b"renderLatteWall", b"buildLatteMotionCoach", b"decodeBookooFrame",
                b"connectBleScale", b"initTempWheel", b"sortBeansPinyin",
                b"applyStationMode", b"applyBrewRole", b"buildLatteComparePanel",
                b"buildLatteTile", b"interpolateGhostAt", b"renderHeroSvgViz",
                b"renderHeroCoaching", b"_updateTimerParamSummary",
                b"updateParamsFoldSummary", b"_getTimerRecipeMarks", b"focusBrewPhase",
                b"scrubChartByClientX", b"_renderTimerCurve", b"quickSaveBeanWeight",
                b"openLatteCompareWith", b"buildBedWipeComparator", b"syncGrindRailUI",
                b"updateBleDockBar", b"renderPhaseScoreExplain",
                b"syncMobileParamsAutoOpen", b"syncGrindBedState",
            ):
                self.assertIn(sym, bjs)
            self.assertNotIn(b"renderTriageBars", bjs)
            st_css, _, bcss = self._req(srv, "GET", "/style.css")
            self.assertEqual(st_css, 200)
            self.assertIn(b"font-size:16px!important", bcss)
            self.assertIn(b"touch-action:manipulation", bcss)
        finally:
            srv.shutdown()
            srv.server_close()
            th.join()


if __name__ == "__main__":
    unittest.main()
