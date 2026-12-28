import copy
from contextlib import closing
import http.client
import json
import sqlite3
import tempfile
import threading
import unittest
from pathlib import Path

from server.collector import Store, make_server
from server.protocol import decode


def frame(kind=0x0B):
    # Constructed protocol fixture, not a physical device capture.
    b = bytearray(20)
    b[:2] = bytes([3, kind])
    if kind == 0x0B:
        b[2:5] = (90000).to_bytes(3, "big")
        b[5] = 2  # Display ounces; protocol weight is still grams.
        b[6] = ord("-")
        b[7:10] = (123456).to_bytes(3, "big")
        b[10] = ord("+")
        b[11:13] = (234).to_bytes(2, "big")
        b[13] = 87
    elif kind == 0x0D:
        b[2] = 0
        b[3:6] = (30000).to_bytes(3, "big")
        b[6] = b[10] = ord("+")
        b[7:10] = (3600).to_bytes(3, "big")
        b[11:13] = (120).to_bytes(2, "big")
    elif kind == 0x0F:
        b[2] = ord("+")
        b[3:6] = (1800).to_bytes(3, "big")
    for x in b[:-1]:
        b[-1] ^= x
    return b.hex()


def payload():
    return {"device_id": "bookoo-s3-01", "boot_id": "test-boot", "scale_address": "aa:bb:cc:dd:ee:ff",
            "dropped": 0, "samples": [{"seq": 0, "uptime_ms": 1000, "unix_ms": None,
                                      "characteristic": "ff11", "raw": frame()}]}


class Tests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.path = str(Path(self.tmp.name) / "data.sqlite3")
        self.store = Store(self.path)

    def tearDown(self):
        self.tmp.cleanup()

    def count(self):
        with closing(sqlite3.connect(self.path)) as db:
            return db.execute("SELECT count(*) FROM samples").fetchone()[0]

    def test_full_width_sign_and_units(self):
        r = decode(frame())
        self.assertEqual((r["weight_cg"], r["timer_ms"], r["flow_cgps"], r["battery_pct"]),
                         (-123456, 90000, 234, 87))
        self.assertEqual(decode(frame(0x0F))["powder_cg"], 1800)
        self.assertEqual(decode(frame(0x0D))["event"], 0)
        self.assertEqual(decode(frame(0x44))["kind"], "unknown")
        # Real BOOKOO Ultra auto-start event frame: unused settlement bytes are zero-padded.
        auto_start = decode("030d01000000000000000000000000000000000f")
        self.assertEqual(
            (auto_start["kind"], auto_start["event"], auto_start["timer_ms"],
             auto_start["weight_cg"], auto_start["result_centi"]),
            ("event", 1, 0, None, None),
        )
        # Valid-checksum frames with unexpected payload values degrade to unknown instead of 400.
        weird = bytearray(20)
        weird[:3] = bytes([3, 0x0D, 9])
        for x in weird[:-1]:
            weird[-1] ^= x
        self.assertEqual(decode(weird.hex())["kind"], "unknown")
        for bad in ["00", "g" * 40, frame()[:-2] + "00", " " * 40]:
            with self.assertRaises(ValueError):
                decode(bad)

    def test_retry_deduplicates_and_survives_restart(self):
        p = payload()
        self.assertEqual(self.store.save(p, p["device_id"])["inserted"], 1)
        self.assertEqual(Store(self.path).save(p, p["device_id"])["inserted"], 0)
        self.assertEqual(self.count(), 1)
        p["boot_id"] = "next-boot"
        self.store.save(p, p["device_id"])
        self.assertEqual(self.count(), 2)

    def test_validation_is_atomic_and_conflicts_do_not_overwrite(self):
        p = payload()
        second = copy.deepcopy(p["samples"][0]); second["seq"] = 1; second["raw"] = "0" * 40
        p["samples"].append(second)
        with self.assertRaises(ValueError):
            self.store.save(p, p["device_id"])
        self.assertEqual(self.count(), 0)
        p = payload()
        self.store.save(p, p["device_id"])
        p["samples"][0]["uptime_ms"] = 2000
        with self.assertRaises(ValueError):
            self.store.save(p, p["device_id"])
        self.assertEqual(self.count(), 1)
        for edit in [{"device_id": "other"}, {"samples": []}, {"scale_address": "invalid"}, {"dropped": True}]:
            with self.assertRaises(ValueError):
                self.store.save(payload() | edit, "bookoo-s3-01")

    def test_http_auth_validation_commit_and_retry(self):
        token = "a" * 48
        server = make_server(("127.0.0.1", 0), self.path, token, "bookoo-s3-01")
        worker = threading.Thread(target=server.serve_forever, daemon=True); worker.start()
        def send(body, bearer=token, path="/v1/samples"):
            c = http.client.HTTPConnection(*server.server_address, timeout=3)
            c.request("POST", path, body, {"Content-Type": "application/json", "Authorization": "Bearer " + bearer})
            r = c.getresponse(); result = r.status, json.loads(r.read()); c.close(); return result
        try:
            encoded = json.dumps(payload())
            self.assertEqual(send(encoded, "wrong")[0], 401)
            self.assertEqual(send("[]")[0], 400)
            self.assertEqual(send("{" + " " * 65536)[0], 413)
            status, ack = send(encoded)
            self.assertEqual(status, 200)
            self.assertEqual((ack["last_seq"], ack["accepted"], ack["inserted"]), (0, 1, 1))
            self.assertEqual(send(encoded)[1]["inserted"], 0)
            self.assertEqual(self.count(), 1)
        finally:
            server.shutdown(); server.server_close(); worker.join()

    def test_bootstrap_brew_deeplink_and_share_poster_asset(self):
        token = "a" * 48
        def wframe(timer_ms, weight_cg):
            b = bytearray(20)
            b[:2] = bytes([3, 0x0B])
            b[2:5] = timer_ms.to_bytes(3, "big")
            b[5] = 1
            b[6] = b[10] = ord("+")
            b[7:10] = weight_cg.to_bytes(3, "big")
            b[13] = 85
            ck = 0
            for v in b[:19]:
                ck ^= v
            b[19] = ck
            return b.hex()
        p1 = {
            "device_id": "bookoo-s3-01", "boot_id": "boot-1", "scale_address": "aa:bb:cc:dd:ee:ff", "dropped": 0,
            "samples": [
                {"seq": 0, "uptime_ms": 1000, "unix_ms": 1730000001000, "characteristic": "ff11", "raw": wframe(1000, 5000)},
                {"seq": 1, "uptime_ms": 20000, "unix_ms": 1730000020000, "characteristic": "ff11", "raw": wframe(20000, 25000)},
                {"seq": 2, "uptime_ms": 21000, "unix_ms": 1730000021000, "characteristic": "ff11", "raw": wframe(20000, 25000)},
            ],
        }
        p2 = {
            "device_id": "bookoo-s3-01", "boot_id": "boot-2", "scale_address": "aa:bb:cc:dd:ee:ff", "dropped": 0,
            "samples": [
                {"seq": 0, "uptime_ms": 1000, "unix_ms": 1730001001000, "characteristic": "ff11", "raw": wframe(1000, 6000)},
                {"seq": 1, "uptime_ms": 25000, "unix_ms": 1730001025000, "characteristic": "ff11", "raw": wframe(25000, 30000)},
            ],
        }
        self.store.save(p1, "bookoo-s3-01")
        self.store.save(p2, "bookoo-s3-01")
        server = make_server(("127.0.0.1", 0), self.path, token, "bookoo-s3-01", public_notebook=True)
        worker = threading.Thread(target=server.serve_forever, daemon=True); worker.start()
        def get(path):
            c = http.client.HTTPConnection(*server.server_address, timeout=3)
            c.request("GET", path)
            r = c.getresponse(); body = r.read(); hdrs = dict(r.getheaders()); c.close(); return r.status, hdrs, body
        try:
            st, _, html = get("/")
            self.assertEqual(st, 200)
            import re
            m = re.search(rb"share_poster\.js\?v=([0-9a-f]+)", html)
            self.assertIsNotNone(m)
            jst, jhdr, jbody = get("/" + m.group(0).decode())
            self.assertEqual(jst, 200)
            self.assertIn("immutable", jhdr.get("Cache-Control", ""))
            self.assertIn(b"makeQrMatrix", jbody)
            st1, _, b1 = get("/api/bootstrap")
            self.assertEqual(st1, 200)
            d1 = json.loads(b1)
            self.assertEqual(d1["detail"]["id"], 2)
            st2, _, b2 = get("/api/bootstrap?brew=1")
            self.assertEqual(st2, 200)
            d2 = json.loads(b2)
            self.assertEqual(d2["detail"]["id"], 1)
        finally:
            server.shutdown(); server.server_close(); worker.join()

    def test_ota_firmware_manifest_and_binary_auth_and_integrity(self):
        import hashlib
        token = "o" * 40
        ota_dir = Path(self.tmp.name) / "ota"
        server = make_server(("127.0.0.1", 0), self.path, token, "bookoo-s3-01", public_notebook=True, ota_dir=ota_dir)
        worker = threading.Thread(target=server.serve_forever, daemon=True)
        worker.start()

        def req(path, auth=None):
            c = http.client.HTTPConnection(*server.server_address, timeout=3)
            hdrs = {"Authorization": f"Bearer {auth}"} if auth else {}
            c.request("GET", path, headers=hdrs)
            r = c.getresponse()
            body = r.read()
            rh = dict(r.getheaders())
            c.close()
            return r.status, rh, body

        try:
            # Unauthenticated -> 401
            self.assertEqual(req("/v1/firmware/manifest")[0], 401)
            self.assertEqual(req("/v1/firmware/binary")[0], 401)

            # Authenticated when unstaged -> empty manifest & 404 binary
            st, _, b = req("/v1/firmware/manifest", auth=token)
            self.assertEqual(st, 200)
            self.assertEqual(json.loads(b)["version"], "")
            self.assertEqual(req("/v1/firmware/binary", auth=token)[0], 404)

            # Stage valid release -> returns manifest + verified binary
            ota_dir.mkdir(parents=True, exist_ok=True)
            fw = b"\xe9\x02\x00\x00" + b"FAKE_ESP32_FIRMWARE" * 32
            sha = hashlib.sha256(fw).hexdigest()
            (ota_dir / "firmware.bin").write_bytes(fw)
            (ota_dir / "manifest.json").write_text(json.dumps({
                "version": "2.1.0-test", "file": "firmware.bin", "size": len(fw), "sha256": sha,
            }), encoding="utf-8")

            st, _, mb = req("/v1/firmware/manifest", auth=token)
            self.assertEqual(st, 200)
            mf = json.loads(mb)
            self.assertEqual((mf["version"], mf["sha256"], mf["size"]), ("2.1.0-test", sha, len(fw)))

            st, bh, bb = req("/v1/firmware/binary", auth=token)
            self.assertEqual(st, 200)
            self.assertEqual(bb, fw)
            self.assertEqual(bh.get("X-Firmware-Sha256"), sha)

            # Tampered manifest sha256 -> refused cleanly (empty manifest & 404)
            (ota_dir / "manifest.json").write_text(json.dumps({
                "version": "2.1.0-bad", "file": "firmware.bin", "size": len(fw), "sha256": "0" * 64,
            }), encoding="utf-8")
            st, _, mb2 = req("/v1/firmware/manifest", auth=token)
            self.assertEqual(st, 200)
            self.assertEqual(json.loads(mb2)["version"], "")
            self.assertEqual(req("/v1/firmware/binary", auth=token)[0], 404)
        finally:
            server.shutdown()
            server.server_close()
            worker.join()


if __name__ == "__main__":
    unittest.main()
