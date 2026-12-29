import http.client
import json
import tempfile
import threading
import time
import unittest
from contextlib import closing
from pathlib import Path

from server import ai_review, collector, notebook, spaces


def _weight_frame(timer_ms: int, weight_cg: int, flow_cgps: int) -> str:
    b = bytearray(20)
    b[:2] = bytes([3, 0x0B])
    b[2:5] = timer_ms.to_bytes(3, "big")
    b[5] = 1
    b[6] = ord("+") if weight_cg >= 0 else ord("-")
    b[7:10] = abs(weight_cg).to_bytes(3, "big")
    b[10] = ord("+") if flow_cgps >= 0 else ord("-")
    b[11:13] = abs(flow_cgps).to_bytes(2, "big")
    b[13] = 90
    ck = 0
    for x in b[:19]:
        ck ^= x
    b[19] = ck
    return b.hex()


class ManualBrewTests(unittest.TestCase):
    def _start(self, db_path, reviewer=None):
        token = "t" * 32
        srv = collector.make_server(
            ("127.0.0.1", 0), str(db_path), token, "bookoo-s3-01",
            public_notebook=True, reviewer=reviewer,
        )
        t = threading.Thread(target=srv.serve_forever, daemon=True)
        t.start()
        return srv, srv.server_address[1], token

    def _req(self, port, method, path, body=None, headers=None):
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
        conn.close()
        return resp.status, json.loads(data.decode("utf-8")) if data else None

    def test_web_timer_and_quick_manual_brew_curves_inventory_ai_and_delete_protection(self):
        with tempfile.TemporaryDirectory() as td:
            db_path = Path(td) / "readings.sqlite3"
            srv, port, token = self._start(db_path)
            try:
                # 1. Seed a hardware scale brew first so we verify samples/protection
                ingest_payload = {
                    "device_id": "bookoo-s3-01",
                    "boot_id": "boot-manual-1",
                    "scale_address": "aa:bb:cc:dd:ee:01",
                    "dropped": 0,
                    "samples": [
                        {"seq": 0, "uptime_ms": 1000, "unix_ms": 1735200000000, "characteristic": "ff11", "raw": _weight_frame(0, 0, 0)},
                        {"seq": 1, "uptime_ms": 11000, "unix_ms": 1735200010000, "characteristic": "ff11", "raw": _weight_frame(10000, 12000, 800)},
                        {"seq": 2, "uptime_ms": 31000, "unix_ms": 1735200030000, "characteristic": "ff11", "raw": _weight_frame(30000, 22000, 0)},
                    ],
                }
                st, _ = self._req(port, "POST", "/v1/samples", ingest_payload, headers={"Authorization": f"Bearer {token}"})
                self.assertEqual(st, 200)

                # 2. Add a bean with 100g stock
                st, bean = self._req(port, "POST", "/api/beans", {"name": "水洗耶加", "weight_g": 100, "active": True, "analyze": False})
                self.assertEqual(st, 200)
                bean_id = bean["id"]

                # 3. Record a live web_timer brew with 3 stages
                st, timer_brew = self._req(port, "POST", "/api/brews/manual", {
                    "source": "web_timer",
                    "duration_s": 145,
                    "final_g": 240,
                    "dose_g": 15,
                    "temp_c": 92,
                    "bean_id": bean_id,
                    "notes": "V60 网页三段计时",
                    "stages": [
                        {"start_s": 0, "end_s": 12, "target_g": 45},
                        {"start_s": 40, "end_s": 68, "target_g": 150},
                        {"start_s": 82, "end_s": 108, "target_g": 240},
                    ],
                })
                self.assertEqual(st, 200)
                self.assertEqual(timer_brew["source"], "web_timer")
                self.assertEqual(timer_brew["bean"], "水洗耶加")
                self.assertGreater(len(timer_brew["points_packed"]), 20)
                self.assertEqual(timer_brew["points_packed"][-1][1], 24000)

                # 4. Record a 10-second quick manual brew (5-pour preset)
                st, quick_brew = self._req(port, "POST", "/api/brews/manual", {
                    "source": "manual",
                    "duration_s": 130,
                    "final_g": 225,
                    "dose_g": 15,
                    "temp_c": 91,
                    "bean_id": bean_id,
                    "pour_count": 5,
                })
                self.assertEqual(st, 200)
                self.assertEqual(quick_brew["source"], "manual")
                self.assertGreater(len(quick_brew["points_packed"]), 20)

                # 4b. Record a Web Bluetooth direct-connect brew with high-res raw points
                ble_pts = [[i * 250, min(23500, i * 45), 360 if i < 500 else 0] for i in range(600)]
                st, ble_brew = self._req(port, "POST", "/api/brews/manual", {
                    "source": "web_ble",
                    "duration_s": 149.8,
                    "final_g": 235.0,
                    "dose_g": 15,
                    "temp_c": 92,
                    "bean_id": bean_id,
                    "points": ble_pts,
                    "notes": "网页蓝牙直连测试",
                })
                self.assertEqual(st, 200)
                self.assertEqual(ble_brew["source"], "web_ble")
                self.assertLessEqual(len(ble_brew["points_packed"]), 362)
                self.assertGreater(len(ble_brew["points_packed"]), 100)
                self.assertEqual(ble_brew["points_packed"][-1][1], 23500)

                # 5. Verify zero pollution in hardware samples table & AI feature extraction works
                with closing(collector.Store(db_path).connect()) as db:
                    sample_cnt = db.execute("SELECT COUNT(*) FROM samples").fetchone()[0]
                    self.assertEqual(sample_cnt, 3)
                    ai_ctx = ai_review.build_prompt_payload(db, timer_brew["id"])
                    self.assertEqual(ai_ctx["current_brew"]["curve_stats"]["final_water_g"], 240.0)
                    self.assertGreaterEqual(ai_ctx["current_brew"]["curve_stats"]["pour_count"], 2)
                    full_detail = notebook.brew_detail(db, timer_brew["id"], compact=False)
                    self.assertEqual(full_detail["points"][-1]["w"], 24000)

                # 6. Verify bean inventory deducted all three brews (100 - 15 - 15 - 15 = 55g)
                st, bean_after = self._req(port, "GET", f"/api/beans/{bean_id}")
                self.assertEqual(st, 200)
                self.assertEqual(bean_after["remaining_g"], 55.0)
                self.assertEqual(bean_after["brew_count"], 3)

                # 7. Validation errors return 400
                st, _ = self._req(port, "POST", "/api/brews/manual", {"source": "manual", "duration_s": 5, "final_g": 200})
                self.assertEqual(st, 400)
                st, _ = self._req(port, "POST", "/api/brews/manual", {"source": "scale", "duration_s": 120, "final_g": 200})
                self.assertEqual(st, 400)

                # 8. Hardware scale brew #1 cannot be deleted (403)
                st, err = self._req(port, "POST", "/api/brews/1/delete", {})
                self.assertEqual(st, 403)
                self.assertIn("电子秤", err["error"])

                # 9. Manual brew CAN be deleted and restores bean remaining_g (55 + 15 = 70g)
                st, del_res = self._req(port, "POST", f"/api/brews/{quick_brew['id']}/delete", {})
                self.assertEqual(st, 200)
                self.assertTrue(del_res["ok"])
                st, _ = self._req(port, "GET", f"/api/brews/{quick_brew['id']}")
                self.assertEqual(st, 404)
                st, bean_final = self._req(port, "GET", f"/api/beans/{bean_id}")
                self.assertEqual(bean_final["remaining_g"], 70.0)
            finally:
                srv.shutdown()
                srv.server_close()

    def test_manual_brew_grind_eval_validation_persistence_and_ai_payload(self):
        with tempfile.TemporaryDirectory() as td:
            db_path = Path(td) / "readings.sqlite3"
            srv, port, _ = self._start(db_path)
            try:
                st, bean = self._req(port, "POST", "/api/beans", {"name": "日晒瑰夏", "weight_g": 200, "active": True, "analyze": False})
                self.assertEqual(st, 200)
                bean_id = bean["id"]

                # 1. Valid grind_eval across web_timer, manual, and web_ble modes (trimmed)
                cases = [
                    ("web_timer", "  C40 22格  ", "C40 22格", {
                        "stages": [{"start_s": 0, "end_s": 15, "target_g": 45}, {"start_s": 40, "end_s": 90, "target_g": 240}],
                    }),
                    ("manual", "中细", "中细", {"pour_count": 3}),
                    ("web_ble", "  EK43 6.5  ", "EK43 6.5", {
                        "points": [[0, 0, 0], [30000, 12000, 400], [120000, 24000, 0]],
                    }),
                ]
                created_ids = []
                for source, raw_grind, expected, extra in cases:
                    payload = {
                        "source": source,
                        "duration_s": 120,
                        "final_g": 240,
                        "dose_g": 15,
                        "temp_c": 92,
                        "bean_id": bean_id,
                        "grind_eval": raw_grind,
                        **extra,
                    }
                    st, brew = self._req(port, "POST", "/api/brews/manual", payload)
                    self.assertEqual(st, 200, f"Expected 200 for {source}")
                    self.assertEqual(brew["grind_eval"], expected)
                    self.assertEqual(brew["grind_source"], "manual")
                    created_ids.append((brew["id"], expected))

                # 2. Omitted, None, empty, and whitespace-only grind_eval persist as empty strings
                for empty_case in (None, "", "   \t  ", "OMIT"):
                    payload = {
                        "source": "manual",
                        "duration_s": 120,
                        "final_g": 240,
                        "dose_g": 15,
                        "temp_c": 92,
                    }
                    if empty_case != "OMIT":
                        payload["grind_eval"] = empty_case
                    st, brew = self._req(port, "POST", "/api/brews/manual", payload)
                    self.assertEqual(st, 200)
                    self.assertEqual(brew["grind_eval"], "")
                    self.assertEqual(brew["grind_source"], "")

                # 3. Verify DB columns and ai_review.build_prompt_payload include grind_eval
                with closing(collector.Store(db_path).connect()) as db:
                    for bid, expected in created_ids:
                        row = db.execute("SELECT grind_eval, grind_source FROM brews WHERE id=?", (bid,)).fetchone()
                        self.assertEqual(row["grind_eval"], expected)
                        self.assertEqual(row["grind_source"], "manual")
                        ai_ctx = ai_review.build_prompt_payload(db, bid)
                        self.assertEqual(ai_ctx["current_brew"]["grind_eval"], expected)

                # 4. Exact 40-char trimmed grind_eval succeeds; 41-char and non-string fail with 400
                exact_40 = "a" * 40
                st, brew_40 = self._req(port, "POST", "/api/brews/manual", {
                    "source": "web_timer",
                    "duration_s": 120,
                    "final_g": 240,
                    "grind_eval": f"  {exact_40}  ",
                })
                self.assertEqual(st, 200)
                self.assertEqual(brew_40["grind_eval"], exact_40)

                for bad_grind in ("x" * 41, 22, ["C40"], True, {"clicks": 22}):
                    st, _ = self._req(port, "POST", "/api/brews/manual", {
                        "source": "manual",
                        "duration_s": 120,
                        "final_g": 240,
                        "grind_eval": bad_grind,
                    })
                    self.assertEqual(st, 400, f"Expected 400 for bad grind_eval={bad_grind!r}")
            finally:
                srv.shutdown()
                srv.server_close()


if __name__ == "__main__":
    unittest.main()
