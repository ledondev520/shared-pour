import http.client
import json
import tempfile
import threading
import unittest
from pathlib import Path

from server import sensory
from server.collector import make_server


class SensoryRadarTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.db_path = str(Path(self.tmp.name) / "sensory.sqlite3")
        self.srv = make_server(("127.0.0.1", 0), self.db_path, "s" * 40, "bookoo-s3-01", public_notebook=True)
        self.th = threading.Thread(target=self.srv.serve_forever, daemon=True)
        self.th.start()

    def tearDown(self):
        self.srv.shutdown()
        self.srv.server_close()
        self.th.join()
        self.tmp.cleanup()

    def _req(self, method, path, body=None):
        c = http.client.HTTPConnection(*self.srv.server_address, timeout=5)
        hdrs = {"X-Notebook": "1"}
        raw = None
        if body is not None:
            hdrs["Content-Type"] = "application/json"
            raw = json.dumps(body)
        c.request(method, path, raw, hdrs)
        r = c.getresponse()
        data = r.read()
        c.close()
        return r.status, json.loads(data) if data.startswith((b"{", b"[")) else data

    def test_sensory_only_tasting_aggregates_per_brew_and_bean_and_hides_when_empty(self):
        st, b1 = self._req("POST", "/api/beans", {
            "name": "哥伦比亚 希望庄园 水洗瑰夏", "origin": "哥伦比亚", "process": "水洗", "weight_g": 200, "active": True,
        })
        self.assertEqual(st, 200)
        st, b2 = self._req("POST", "/api/beans", {
            "name": "埃塞 耶加雪菲", "origin": "埃塞俄比亚", "process": "日晒", "weight_g": 150,
        })
        self.assertEqual(st, 200)
        self.assertIsNone(b1["sensory_summary"])
        self.assertIsNone(b2["sensory_summary"])

        st, brew1 = self._req("POST", "/api/brews/manual", {
            "source": "manual", "duration_s": 140, "final_g": 240, "dose_g": 15, "temp_c": 92, "bean_id": b1["id"], "analyze": False,
        })
        self.assertEqual(st, 200)
        st, brew2 = self._req("POST", "/api/brews/manual", {
            "source": "manual", "duration_s": 150, "final_g": 250, "dose_g": 15, "temp_c": 91, "bean_id": b1["id"], "analyze": False,
        })
        self.assertEqual(st, 200)

        # Sensory-only comment (no text, no photo) MUST succeed and aggregate
        st, c1 = self._req("POST", f"/api/brews/{brew1['id']}/comments?compact=1&lite=1", {
            "author": "朋友A",
            "content": "",
            "sensory": {
                "colors": ["orange", "yellow"],
                "notes": ["水蜜桃", "柠檬"],
                "radar": {"aroma": 5, "acidity": 4, "sweetness": 5, "body": 3, "aftertaste": 4},
            },
        })
        self.assertEqual(st, 200)
        self.assertEqual(c1["sensory_summary"]["count"], 1)
        self.assertEqual(c1["sensory_summary"]["radar"]["sweetness"], 5.0)
        self.assertEqual(c1["comments"][0]["sensory"]["colors"], ["orange", "yellow"])

        # Second rating on brew2 for same bean b1 -> bean b1 aggregates across both brews, b2 stays None!
        st, c2 = self._req("POST", f"/api/brews/{brew2['id']}/comments?compact=1&lite=1", {
            "author": "朋友B",
            "content": "尾韵很甜",
            "sensory": {
                "colors": ["orange", "red"],
                "notes": ["水蜜桃", "红樱桃"],
                "radar": {"aroma": 3, "acidity": 4, "sweetness": 3, "body": 5, "aftertaste": 4},
            },
        })
        self.assertEqual(st, 200)

        st, beans_resp = self._req("GET", "/api/beans")
        self.assertEqual(st, 200)
        by_id = {x["id"]: x for x in beans_resp}
        s1 = by_id[b1["id"]]["sensory_summary"]
        self.assertIsNotNone(s1)
        self.assertEqual(s1["count"], 2)
        self.assertEqual(s1["radar_count"], 2)
        self.assertEqual(s1["radar"], {"aroma": 4.0, "acidity": 4.0, "sweetness": 4.0, "body": 4.0, "aftertaste": 4.0})
        self.assertEqual(s1["colors"][0], {"key": "orange", "count": 2})
        self.assertEqual(s1["notes"][0], {"name": "水蜜桃", "count": 2})
        # Bean b2 has no tastings -> sensory_summary MUST remain None so UI hides radar
        self.assertIsNone(by_id[b2["id"]]["sensory_summary"])

        # Invalid radar score rejected cleanly with 400
        st, _ = self._req("POST", f"/api/brews/{brew1['id']}/comments", {
            "content": "", "sensory": {"radar": {"sweetness": 9}},
        })
        self.assertEqual(st, 400)

        # Bundle exposes sensory_ui hooks & coach formatter works
        st, bundle = self._req("GET", "/bundle.js")
        self.assertEqual(st, 200)
        for sym in (b"buildSensoryRadarSvg", b"getDraftSensory", b"drawPosterSensoryRadar", b"syncNotesFoldUI"):
            self.assertIn(sym, bundle)
        coach_str = sensory.format_for_coach(c1["comments"][0]["sensory"])
        self.assertIn("水蜜桃", coach_str)
        self.assertIn("甜感5/5", coach_str)


if __name__ == "__main__":
    unittest.main()
