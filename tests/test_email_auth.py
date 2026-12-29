import http.client
import json
import tempfile
import threading
import unittest
from pathlib import Path

from server.collector import make_server


class EmailAuthMigrationTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.path = str(Path(self.tmp.name) / "email_auth.sqlite3")

    def tearDown(self):
        self.tmp.cleanup()

    def _req(self, addr, path, body=None, cookie=""):
        c = http.client.HTTPConnection(*addr, timeout=3)
        headers = {"Content-Type": "application/json", "X-Notebook": "1"}
        if cookie:
            headers["Cookie"] = cookie
        c.request("GET" if body is None else "POST", path, None if body is None else json.dumps(body), headers)
        r = c.getresponse()
        data = json.loads(r.read())
        raw_cookies = r.headers.get_all("Set-Cookie") or []
        c.close()
        jar = {}
        if cookie:
            for part in cookie.split(";"):
                if "=" in part:
                    k, v = part.strip().split("=", 1)
                    jar[k] = v
        for sc in raw_cookies:
            kv = sc.split(";", 1)[0]
            if "=" in kv:
                k, v = kv.split("=", 1)
                if v:
                    jar[k] = v
                else:
                    jar.pop(k, None)
        merged = "; ".join(f"{k}={v}" for k, v in jar.items())
        return r.status, data, merged

    def test_feature_flag_off_keeps_endpoints_disabled(self):
        server = make_server(("127.0.0.1", 0), self.path, "a" * 48, "bookoo-s3-01", public_notebook=True)
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        try:
            self.assertEqual(self._req(server.server_address, "/api/auth/me")[0], 404)
            self.assertEqual(self._req(server.server_address, "/api/auth/email/request", {"email": "a@example.com"})[0], 404)
            self.assertEqual(self._req(server.server_address, "/api/auth/email/verify", {"email": "a@example.com", "code": "123456"})[0], 404)
        finally:
            server.shutdown()
            server.server_close()
            thread.join()

    def test_two_device_email_bind_and_cross_device_data_migration(self):
        sent = []

        def fake_sender(email, code):
            sent.append((email, code))

        server = make_server(
            ("127.0.0.1", 0), self.path, "a" * 48, "bookoo-s3-01",
            public_notebook=True, email_auth_enabled=True, email_sender=fake_sender,
        )
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        try:
            # --- Device A: anonymous guest sets nickname, claims personal bar, brews & comments ---
            st, _, dev_a = self._req(server.server_address, "/api/status")
            self.assertEqual(st, 200)
            st, _, dev_a = self._req(server.server_address, "/api/guest", {"nickname": "陈六"}, cookie=dev_a)
            self.assertEqual(st, 200)
            st, _, dev_a = self._req(
                server.server_address, "/api/spaces",
                {"title": "陈六手冲台", "slug": "chenbar", "passcode": "6666"},
                cookie=dev_a,
            )
            self.assertEqual(st, 200)
            st, br, dev_a = self._req(
                server.server_address, "/s/chenbar/api/brews/manual",
                {"source": "manual", "duration_s": 140, "final_g": 240, "dose_g": 15, "temp_c": 92},
                cookie=dev_a,
            )
            self.assertEqual(st, 200)
            st, _, dev_a = self._req(
                server.server_address, f"/s/chenbar/api/brews/{br['id']}/comments",
                {"content": "干净花香"},
                cookie=dev_a,
            )
            self.assertEqual(st, 200)

            # Device A binds email via 6-digit verification code
            st, _, dev_a = self._req(
                server.server_address, "/api/auth/email/request",
                {"email": "Chen6@Example.com"}, cookie=dev_a,
            )
            self.assertEqual(st, 200)
            self.assertEqual(len(sent), 1)
            code1 = sent[0][1]

            # Wrong code is rejected cleanly
            st, _, _ = self._req(
                server.server_address, "/api/auth/email/verify",
                {"email": "chen6@example.com", "code": "000000" if code1 != "000000" else "999999"},
                cookie=dev_a,
            )
            self.assertEqual(st, 400)

            # Correct code binds & migrates Device A's personal bar + comment
            st, ver_a, dev_a = self._req(
                server.server_address, "/api/auth/email/verify",
                {"email": "chen6@example.com", "code": code1}, cookie=dev_a,
            )
            self.assertEqual(st, 200)
            self.assertEqual(ver_a["migrated_spaces"], 1)
            self.assertEqual(ver_a["migrated_comments"], 1)
            self.assertEqual(ver_a["user"]["nickname"], "陈六")

            # --- Device B: brand-new phone/browser with zero prior cookies ---
            st, before_b, dev_b = self._req(server.server_address, "/s/chenbar/api/status")
            self.assertEqual(st, 200)
            self.assertFalse(before_b["space"]["is_owner"])
            self.assertIsNone(before_b["my_space"])

            st, _, dev_b = self._req(
                server.server_address, "/api/auth/email/request",
                {"email": "chen6@example.com"}, cookie=dev_b,
            )
            self.assertEqual(st, 200)
            code2 = sent[1][1]
            st, ver_b, dev_b = self._req(
                server.server_address, "/api/auth/email/verify",
                {"email": "chen6@example.com", "code": code2}, cookie=dev_b,
            )
            self.assertEqual(st, 200)

            # Device B now owns /s/chenbar/, inherits nickname "陈六", and owns Device A's comments!
            st, after_b, dev_b = self._req(server.server_address, "/s/chenbar/api/status", cookie=dev_b)
            self.assertEqual(st, 200)
            self.assertTrue(after_b["space"]["is_owner"])
            self.assertEqual(after_b["my_space"]["slug"], "chenbar")
            self.assertEqual(after_b["guest"]["name"], "陈六")

            st, det_b, _ = self._req(server.server_address, f"/s/chenbar/api/brews/{br['id']}", cookie=dev_b)
            self.assertEqual(st, 200)
            self.assertTrue(det_b["comments"][0]["is_mine"])

            # Device B also sees comment ownership via /api/bootstrap, /api/sync, /api/brews/batch
            st, boot_b, _ = self._req(server.server_address, f"/s/chenbar/api/bootstrap?brew={br['id']}", cookie=dev_b)
            self.assertEqual(st, 200)
            self.assertEqual(boot_b["status"]["guest"]["name"], "陈六")
            self.assertTrue(boot_b["detail"]["comments"][0]["is_mine"])

            st, sync_b, _ = self._req(server.server_address, f"/s/chenbar/api/sync?wait=0&brew={br['id']}", cookie=dev_b)
            self.assertEqual(st, 200)
            self.assertEqual(sync_b["status"]["guest"]["name"], "陈六")
            self.assertTrue(sync_b["detail"]["comments"][0]["is_mine"])

            st, batch_b, _ = self._req(server.server_address, f"/s/chenbar/api/brews/batch?ids={br['id']}", cookie=dev_b)
            self.assertEqual(st, 200)
            self.assertTrue(batch_b["items"][str(br["id"])]["comments"][0]["is_mine"])

            # Device B cannot claim a duplicate 2nd personal bar for the same logged-in user
            st, dup_err, _ = self._req(
                server.server_address, "/api/spaces",
                {"title": "陈六二号店", "slug": "chenbar2", "passcode": "6666"},
                cookie=dev_b,
            )
            self.assertEqual(st, 400)
            self.assertIn("每人限认领 1 间", dup_err["error"])

            # Logout clears user session on Device B
            st, _, dev_b = self._req(server.server_address, "/api/auth/logout", {}, cookie=dev_b)
            self.assertEqual(st, 200)
            st, out_b, _ = self._req(server.server_address, "/s/chenbar/api/status", cookie=dev_b)
            self.assertEqual(st, 200)
            self.assertFalse(out_b["space"]["is_owner"])
        finally:
            server.shutdown()
            server.server_close()
            thread.join()

    def test_failed_mail_delivery_preserves_prior_valid_otp(self):
        sent = []
        fail_next = [False]

        def flaky_sender(email, code):
            if fail_next[0]:
                raise RuntimeError("SMTP 暂不可用")
            sent.append((email, code))

        server = make_server(
            ("127.0.0.1", 0), self.path, "a" * 48, "bookoo-s3-01",
            public_notebook=True, email_auth_enabled=True, email_sender=flaky_sender,
        )
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        try:
            st, _, jar = self._req(server.server_address, "/api/auth/email/request", {"email": "otp@example.com"})
            self.assertEqual(st, 200)
            valid_code = sent[0][1]

            # Next send fails at SMTP layer -> 503, must NOT overwrite/invalidate valid_code!
            fail_next[0] = True
            st, _, _ = self._req(server.server_address, "/api/auth/email/request", {"email": "otp@example.com"}, cookie=jar)
            self.assertEqual(st, 503)

            st, ver, _ = self._req(
                server.server_address, "/api/auth/email/verify",
                {"email": "otp@example.com", "code": valid_code}, cookie=jar,
            )
            self.assertEqual(st, 200)
            self.assertTrue(ver["ok"])
        finally:
            server.shutdown()
            server.server_close()
            thread.join()


if __name__ == "__main__":
    unittest.main()
