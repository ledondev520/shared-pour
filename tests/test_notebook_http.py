import http.client
import json
import threading
import unittest
import test_notebook
from server.collector import make_server


class NotebookHTTPTests(unittest.TestCase):
    setUp = test_notebook.NotebookTests.setUp
    tearDown = test_notebook.NotebookTests.tearDown
    send = test_notebook.NotebookTests.send
    brews = test_notebook.NotebookTests.brews

    def test_private_session_and_annotation_permissions(self):
        self.send(0,0,0);self.send(100,100,100)
        brew_id=self.brews()[0]['id']
        key='n'*48
        server=make_server(('127.0.0.1',0),self.store.path,'a'*48,'bookoo-s3-01',key)
        thread=threading.Thread(target=server.serve_forever,daemon=True);thread.start()
        def req(path,body=None,cookie=None,header=True):
            c=http.client.HTTPConnection(*server.server_address,timeout=3)
            headers={'Content-Type':'application/json'}
            if cookie:headers['Cookie']=cookie
            if header:headers['X-Notebook']='1'
            c.request('GET' if body is None else 'POST',path,None if body is None else json.dumps(body),headers)
            r=c.getresponse(); result=r.status,r.getheaders(),r.read();c.close();return result
        try:
            self.assertEqual(req('/api/brews')[0],401)
            self.assertEqual(req('/api/login',{'key':'a'*48})[0],401)  # ingest token is not a notebook key
            code,headers,body=req('/api/login',{'key':key})
            self.assertEqual(code,200)
            cookie=dict(headers)['Set-Cookie'];self.assertIn('HttpOnly; Secure; SameSite=Strict',cookie)
            cookie=cookie.split(';')[0]
            self.assertEqual(req('/api/brews',cookie=cookie)[0],200)
            self.assertEqual(req('/api/brews/'+str(brew_id),{'liked':True},cookie,False)[0],403)
            self.assertEqual(req('/api/brews/'+str(brew_id),{'liked':True},cookie)[0],200)
            self.assertTrue(self.brews()[0]['liked'])
            self.assertEqual(req('/api/brews/9999',cookie=cookie)[0],404)
            self.assertEqual(req('/api/brews/'+str(brew_id),{'notes':'<script>alert(1)</script>'},cookie)[0],200)
            self.assertEqual(req('/../collector.py')[0],404)
            for path in ['/','/app.js','/style.css']:
                result=req(path);self.assertEqual(result[0],200);self.assertIn('Content-Security-Policy',dict(result[1]))
            # Unauthorized private index must not leak inline bootstrap data.
            unauth_html = req('/')[2].decode('utf-8')
            self.assertNotIn('id="boot-data"', unauth_html)
            self.assertIn('<div id="app" hidden>', unauth_html)
            # Authorized index escapes <script> tags safely inside inline boot-data.
            auth_html = req('/', cookie=cookie)[2].decode('utf-8')
            self.assertIn('id="boot-data"', auth_html)
            self.assertNotIn('<script>alert(1)</script>', auth_html)
            self.assertIn('\\u003cscript\\u003ealert(1)\\u003c/script\\u003e', auth_html)
        finally:server.shutdown();server.server_close();thread.join()

    def test_public_notebook_and_comments_endpoint(self):
        self.send(0, 0, 0)
        self.send(20000, 25000, 20000)
        brew_id = self.brews()[0]['id']
        server = make_server(('127.0.0.1', 0), self.store.path, 'a' * 48, 'bookoo-s3-01', 'n' * 48, public_notebook=True)
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        def req(path, body=None, extra_headers=None):
            c = http.client.HTTPConnection(*server.server_address, timeout=3)
            headers = {'Content-Type': 'application/json', 'X-Notebook': '1'}
            if extra_headers:
                headers.update(extra_headers)
            c.request('GET' if body is None else 'POST', path, None if body is None else json.dumps(body), headers)
            r = c.getresponse()
            res = r.status, json.loads(r.read())
            c.close()
            return res
        try:
            code, st = req('/api/status', extra_headers={'X-Forwarded-For': '139.227.12.227'})
            self.assertEqual((code, st['guest_name']), (200, '咖友227'))
            self.assertEqual(req('/api/brews')[0], 200)
            code, detail = req(f'/api/brews/{brew_id}/comments', {'author': '朋友A', 'content': '花香明显'})
            self.assertEqual(code, 200)
            self.assertEqual(len(detail['comments']), 1)
            self.assertEqual(detail['comments'][0]['author'], '朋友A')
            # Blank nickname auto-fills 咖友 + last 3 IP digits.
            code, detail = req(
                f'/api/brews/{brew_id}/comments',
                {'author': '', 'content': '尾韵顺口'},
                extra_headers={'X-Forwarded-For': '10.0.0.42'},
            )
            self.assertEqual(code, 200)
            self.assertEqual(detail['comments'][-1]['author'], '咖友042')
            self.assertEqual(req(f'/api/brews/{brew_id}/comments', {'content': ''})[0], 400)
            # Ingest remains Bearer-protected even when notebook is public.
            self.assertEqual(req('/v1/samples', {'device_id': 'bookoo-s3-01'})[0], 401)
        finally:
            server.shutdown()
            server.server_close()
            thread.join()

    def test_bootstrap_compact_csp_blob_and_static_cache(self):
        # Generate >400 weight points so compact mode downsamples <=361 points.
        for i in range(420):
            self.send(i * 100, i * 60, i * 100)
        self.send(42000, 25200, 44000)
        brew_id = self.brews()[0]['id']
        server = make_server(('127.0.0.1', 0), self.store.path, 'a' * 48, 'bookoo-s3-01', 'n' * 48, public_notebook=True)
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()

        def raw_req(path, headers=None):
            c = http.client.HTTPConnection(*server.server_address, timeout=3)
            c.request('GET', path, None, headers or {})
            r = c.getresponse()
            res = r.status, dict(r.getheaders()), r.read()
            c.close()
            return res

        try:
            code, hdrs, body = raw_req('/')
            self.assertEqual(code, 200)
            self.assertIn("img-src 'self' data: blob:", hdrs['Content-Security-Policy'])
            self.assertIn("'sha256-", hdrs['Content-Security-Policy'])
            html = body.decode('utf-8')
            self.assertIn('分杯', html)
            self.assertIn('<style>', html)
            self.assertIn('data:image/svg+xml,', html)
            self.assertIn('bundle.js?v=', html)
            self.assertIn('id="boot-data"', html)
            self.assertIn('<div id="app">', html)
            self.assertNotIn('<script src="share_poster.js', html)
            self.assertIn('data-poster-src="share_poster.js?v=', html)
            ver = html.split('bundle.js?v=')[1].split('"')[0]

            # Direct /style.css?v= and /favicon.svg?v= remain served with immutable cache.
            css_code, css_hdrs, css_body = raw_req(f'/style.css?v={ver}')
            self.assertEqual(css_code, 200)
            self.assertIn('immutable', css_hdrs['Cache-Control'])
            self.assertGreater(len(css_body), 100)
            fav_code, fav_hdrs, _ = raw_req(f'/favicon.svg?v={ver}')
            self.assertEqual(fav_code, 200)
            self.assertIn('immutable', fav_hdrs['Cache-Control'])

            # Inline boot-data matches /api/bootstrap and supports ?brew= deep-link.
            inline_json = html.split('id="boot-data" type="application/json">', 1)[1].split('</script>', 1)[0]
            inline_boot = json.loads(inline_json)
            self.assertEqual(inline_boot['detail']['id'], brew_id)

            # Immutable caching for hashed static asset + 304 on strong AND weak ETag.
            code, hdrs, bjs = raw_req(f'/bundle.js?v={ver}')
            self.assertEqual(code, 200)
            self.assertIn('immutable', hdrs['Cache-Control'])
            self.assertIn(b'bootstrapLoad', bjs)
            self.assertIn(b'renderReview', bjs)
            self.assertIn(b'renderBeans', bjs)
            code, _, _ = raw_req('/app.js', {'If-None-Match': hdrs['ETag']})
            self.assertEqual(code, 304)
            code, _, _ = raw_req('/app.js', {'If-None-Match': 'W/' + hdrs['ETag']})
            self.assertEqual(code, 304)

            # Single-RTT bootstrap includes compact detail & version keys.
            code, _, body = raw_req('/api/bootstrap')
            self.assertEqual(code, 200)
            boot = json.loads(body)
            self.assertIn('versions', boot['status'])
            self.assertEqual(boot['detail']['id'], brew_id)
            self.assertIn('points_packed', boot['detail'])
            self.assertNotIn('points', boot['detail'])
            self.assertLessEqual(len(boot['detail']['points_packed']), 362)

            # Compact detail endpoint matches bootstrap structure.
            code, _, body = raw_req(f'/api/brews/{brew_id}?compact=1')
            self.assertEqual(code, 200)
            compact_detail = json.loads(body)
            self.assertIn('points_packed', compact_detail)
            self.assertEqual(len(compact_detail['points_packed']), len(boot['detail']['points_packed']))
        finally:
            server.shutdown()
            server.server_close()
            thread.join()

    def test_guest_nickname_client_id_survives_ip_change_and_taste_feedback(self):
        import sqlite3
        from server import ai_review
        self.send(0, 0, 0)
        self.send(30000, 25000, 30000)
        brew_id = self.brews()[0]['id']
        server = make_server(('127.0.0.1', 0), self.store.path, 'a' * 48, 'bookoo-s3-01', public_notebook=True)
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()

        def req(path, body=None, extra=None):
            c = http.client.HTTPConnection(*server.server_address, timeout=3)
            hdrs = {'Content-Type': 'application/json', 'X-Notebook': '1'}
            if extra:
                hdrs.update(extra)
            c.request('GET' if body is None else 'POST', path, None if body is None else json.dumps(body), hdrs)
            r = c.getresponse()
            raw = r.read()
            code = r.status
            c.close()
            return code, json.loads(raw)

        try:
            # Seed one legacy unclaimed comment for IP 1.2.3.227 and one comment by another client_id on same IP.
            with sqlite3.connect(self.store.path) as conn:
                conn.execute(
                    "INSERT INTO brew_comments(brew_id, author, client_id, content, created_ms) VALUES (?,?,?,?,?)",
                    (brew_id, '咖友227', '', '旧留言', 1796000000000),
                )
                conn.execute(
                    "INSERT INTO brew_comments(brew_id, author, client_id, content, created_ms) VALUES (?,?,?,?,?)",
                    (brew_id, '同屋朋友', 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb', '别人的评价', 1796000001000),
                )

            cid = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'
            # 1. Guest visits from another IP (.099) -> still sees legacy 咖友227 in claimable_legacy!
            code, st = req('/api/status', None, {'X-Guest-Id': cid, 'X-Real-IP': '9.8.7.099'})
            self.assertEqual(code, 200)
            self.assertEqual(st['guest']['claimable_legacy'], [{'author': '咖友227', 'count': 1}])

            # 2. Guest posts a comment, then renames to "Helena" & explicitly claims 咖友227
            code, d1 = req(f'/api/brews/{brew_id}/comments?compact=1', {'content': '花香明显'},
                           {'X-Guest-Id': cid, 'X-Real-IP': '1.2.3.227'})
            self.assertEqual(code, 200)
            self.assertTrue(d1['comments'][-1]['is_mine'])

            code, prof = req('/api/guest', {'nickname': 'Helena', 'claim_legacy_authors': ['咖友227']},
                             {'X-Guest-Id': cid, 'X-Real-IP': '9.8.7.099'})
            self.assertEqual(code, 200)
            self.assertEqual(prof['name'], 'Helena')
            self.assertEqual(prof['updated_comments'], 2)
            self.assertEqual(prof['claimable_legacy'], [])

            # 3. Same browser switches to a brand-new 5G IP (.099) -> identity stays Helena!
            code, st2 = req('/api/status', None, {'X-Guest-Id': cid, 'X-Real-IP': '9.8.7.099'})
            self.assertEqual(code, 200)
            self.assertEqual(st2['guest']['name'], 'Helena')
            self.assertTrue(st2['guest']['custom'])

            code, detail = req(f'/api/brews/{brew_id}?compact=1', None, {'X-Guest-Id': cid, 'X-Real-IP': '9.8.7.099'})
            self.assertEqual([c['author'] for c in detail['comments']], ['Helena', '同屋朋友', 'Helena'])
            self.assertEqual([c['is_mine'] for c in detail['comments']], [True, False, True])

            # 4. Interactive taste calibration persists & feeds into Leon's AI prompt payload
            code, td = req(f'/api/brews/{brew_id}?compact=1', {'taste_feedback': 'sour_weak'})
            self.assertEqual(code, 200)
            self.assertEqual(td['taste_feedback'], 'sour_weak')
            with sqlite3.connect(self.store.path) as conn:
                conn.row_factory = sqlite3.Row
                prompt_ctx = ai_review.build_prompt_payload(conn, brew_id)
            self.assertEqual(prompt_ctx['current_brew']['taste_feedback'], '偏酸 / 淡')
            code, _ = req(f'/api/brews/{brew_id}?compact=1', {'taste_feedback': 'invalid_val'})
            self.assertEqual(code, 400)
        finally:
            server.shutdown()
            server.server_close()
            thread.join()
