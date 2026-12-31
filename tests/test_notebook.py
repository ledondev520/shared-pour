from contextlib import closing
import tempfile
import unittest
from pathlib import Path
from server.collector import Store
from server.notebook import (
    add_comment,
    annotate,
    backfill_liftoff,
    brew_detail,
    cleanup_orphan_samples,
    list_brews,
    overview,
)
from test_collector import frame


class NotebookTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.store = Store(str(Path(self.tmp.name) / 'test.sqlite3'))
        self.seq = 0

    def tearDown(self):
        self.tmp.cleanup()

    def send(self, timer, weight, uptime, boot='boot', event=None):
        b = bytearray.fromhex(frame(0x0B if event is None else 0x0D))
        if event is None:
            b[2:5] = timer.to_bytes(3, 'big')
        else:
            b[2] = event
            b[3:6] = timer.to_bytes(3, 'big')
        b[6] = ord('-' if weight < 0 else '+')
        b[7:10] = abs(weight).to_bytes(3, 'big')
        b[-1] = 0
        for x in b[:-1]: b[-1] ^= x
        p = {'device_id':'bookoo-s3-01','boot_id':boot,'scale_address':'aa:bb:cc:dd:ee:ff','dropped':0,
             'samples':[{'seq':self.seq,'uptime_ms':uptime,'unix_ms':1794750000000+uptime,'characteristic':'ff11','raw':b.hex()}]}
        self.seq += 1
        self.store.save(p, 'bookoo-s3-01')
        return p

    def brews(self):
        with closing(self.store.connect()) as db: return list_brews(db)

    def test_idle_stop_reset_and_remove_cup(self):
        self.send(0, 0, 0)
        self.send(100, 100, 100)
        p = self.send(1000, 25000, 1000)
        self.store.save(p, 'bookoo-s3-01')
        self.send(1000, -20000, 1200)
        self.send(1000, -20000, 2600)
        brew = self.brews()[0]
        self.assertEqual((brew['duration_ms'],brew['final_cg'],brew['status']), (1000,25000,'finished'))
        self.assertEqual(len(self.brews()),1)
        self.send(0,0,3000); self.send(100,10,3100)
        self.assertEqual(len(self.brews()),2)
        with closing(self.store.connect()) as db:
            detail = brew_detail(db,brew['id'])
        self.assertEqual(len(detail['points']),3)  # zero baseline + two distinct timer readings

    def test_startup_with_stopped_timer_does_not_create_phantom_cup(self):
        self.send(10500, -9110, 0)
        self.send(10500, -9110, 2000)
        self.assertEqual(self.brews(), [])
        self.send(11000,100,3000)
        self.assertTrue(self.brews()[0]['partial'])

    def test_restart_backlog_and_annotations_survive(self):
        self.send(0,0,0); self.send(100,100,100)
        self.store = Store(self.store.path)
        self.send(200,200,200)
        b = self.brews()[0]
        with closing(self.store.connect()) as db:
            annotate(db,b['id'],{'liked':True,'notes':'甜，下一杯磨粗一点','bean':'测试豆','dose_g':15})
        self.store = Store(self.store.path)
        self.assertEqual(len(self.brews()),1)
        self.assertTrue(self.brews()[0]['liked'])
        self.assertEqual(self.brews()[0]['notes'],'甜，下一杯磨粗一点')
        # A device reboot ends the old stream; its frozen timer is not a new cup.
        self.send(200,200,0,boot='next');self.send(200,200,100,boot='next')
        self.assertEqual(len(self.brews()),1)
        self.assertEqual(self.brews()[0]['status'],'interrupted')

    def test_events_and_invalid_annotations(self):
        self.send(0,0,0,event=1)
        self.send(100,500,100)
        self.send(200,25000,200,event=0)
        b = self.brews()[0]
        self.assertEqual((b['duration_ms'],b['final_cg'],b['status']), (200,25000,'finished'))
        with closing(self.store.connect()) as db:
            for patch in [{'liked':'yes'},{'dose_g':float('nan')},{'notes':'a'*2001},{'status':'fake'}]:
                with self.assertRaises(ValueError): annotate(db,b['id'],patch)

    def test_gap_is_visible_but_delayed_upload_not_a_gap(self):
        self.send(0,0,0);self.send(100,0,100);self.send(5000,1000,5000)
        self.assertTrue(self.brews()[0]['has_gap'])
        with closing(self.store.connect()) as db:
            points=brew_detail(db,self.brews()[0]['id'])['points']
        self.assertFalse(points[1]['gap'])
        self.assertTrue(points[-1]['gap'])

    def test_zero_padded_auto_start_event_starts_brew_cleanly(self):
        self.send(0, 200, 100)
        p = {'device_id': 'bookoo-s3-01', 'boot_id': 'boot', 'scale_address': 'aa:bb:cc:dd:ee:ff', 'dropped': 0,
             'samples': [{'seq': self.seq, 'uptime_ms': 150, 'unix_ms': 1794750000150,
                          'characteristic': 'ff12', 'raw': '030d01000000000000000000000000000000000f'}]}
        self.seq += 1
        self.store.save(p, 'bookoo-s3-01')
        self.send(1000, 250, 200)
        self.send(1000, 250, 2000)
        brew = self.brews()[0]
        self.assertEqual((brew['duration_ms'], brew['final_cg'], brew['status'], brew['partial']),
                         (1000, 250, 'finished', False))

    def test_liftoff_settlement_trims_negative_tail_and_ignores_post_lift_ticks(self):
        # Simulate start-button press spike, real pour, slight touch before lift, then sustained cup lift.
        self.send(0, 0, 0)
        self.send(200, 15000, 200)
        self.send(1000, 0, 1000)
        self.send(30000, 12000, 30000)
        self.send(120500, 30300, 120500)
        self.send(120600, 30290, 120600)
        self.send(120700, 30310, 120700)
        self.send(120800, 30620, 120800)
        self.send(120900, 31350, 120900)
        self.send(121000, 29290, 121000)
        self.send(121100, 22480, 121100)
        self.send(121500, 9000, 121500)
        self.send(124500, -22700, 124500)
        with closing(self.store.connect()) as db:
            count_at_lock = db.execute('SELECT count(*) FROM samples').fetchone()[0]
        # Further unattended timer ticks after lift-off must be ignored and not create a new brew.
        self.send(130000, -22700, 130000)
        self.send(140000, -22700, 140000)
        with closing(self.store.connect()) as db:
            count_after = db.execute('SELECT count(*) FROM samples').fetchone()[0]
            detail = brew_detail(db, self.brews()[0]['id'])
        self.assertEqual(count_after, count_at_lock)
        self.assertEqual(len(self.brews()), 1)
        b = self.brews()[0]
        self.assertEqual((b['duration_ms'], b['final_cg'], b['status'], b['trimmed'], b['practice']),
                         (120700, 30310, 'finished', True, False))
        self.assertEqual(detail['points'][-1]['w'], 30310)
        # Resetting timer to 0 unlocks for next brew.
        self.send(0, 0, 150000)
        self.send(1000, 500, 151000)
        self.assertEqual(len(self.brews()), 2)

    def test_stop_button_press_spike_trimmed_without_affecting_normal_pour(self):
        # Simulate real 301.4g brew ending with a +27.7g stop-button press in last 0.2s
        self.send(0, 0, 0)
        self.send(60000, 15000, 60000)
        for ms in range(199000, 204400, 100):
            self.send(ms, 30140, ms)
        self.send(204400, 30479, 204400)
        self.send(204500, 32910, 204500)
        # Timer freezes for >=1.5s after stopping
        self.send(204500, 30140, 206100)
        b = self.brews()[0]
        self.assertEqual((b['duration_ms'], b['final_cg'], b['status'], b['trimmed']),
                         (204300, 30140, 'finished', True))
        with closing(self.store.connect()) as db:
            detail = brew_detail(db, b['id'])
        self.assertEqual(detail['points'][-1]['w'], 30140)

        # Normal late pour at steady 4g/s (0.4g per 100ms) MUST NOT be falsely trimmed
        self.send(0, 0, 210000)
        self.send(1000, 200, 211000)
        for idx, ms in enumerate(range(120000, 121600, 100)):
            self.send(ms, 23400 + idx * 40, 210000 + ms)
        self.send(121500, 24000, 210000 + 123200)
        b2 = self.brews()[0]
        self.assertEqual((b2['duration_ms'], b2['final_cg'], b2['trimmed']),
                         (121500, 24000, False))

    def test_idle_filtering_keeps_live_reading_and_baseline_without_db_bloat(self):
        first_idle = None
        for i in range(10):
            p = self.send(0, i * 100, i * 100)
            if first_idle is None:
                first_idle = p
        with closing(self.store.connect()) as db:
            self.assertEqual(db.execute('SELECT count(*) FROM samples').fetchone()[0], 0)
            live = overview(db)['latest']
        self.assertEqual(live['weight_cg'], 900)
        # Retrying an already-filtered idle batch stays idempotent.
        self.assertEqual(self.store.save(first_idle, 'bookoo-s3-01')['inserted'], 0)
        # Starting a brew flushes the latest baseline + start sample.
        self.send(100, 1000, 1000)
        with closing(self.store.connect()) as db:
            self.assertEqual(db.execute('SELECT count(*) FROM samples').fetchone()[0], 2)
            detail = brew_detail(db, self.brews()[0]['id'])
        self.assertEqual([p['t'] for p in detail['points']], [0, 100])
        # After timer freezes for >=1.5s, subsequent frozen idle frames are skipped.
        self.send(100, 1000, 2600)
        with closing(self.store.connect()) as db:
            count_frozen = db.execute('SELECT count(*) FROM samples').fetchone()[0]
        self.send(100, 1000, 3600)
        self.send(100, 1000, 4600)
        with closing(self.store.connect()) as db:
            self.assertEqual(db.execute('SELECT count(*) FROM samples').fetchone()[0], count_frozen)
            deleted = cleanup_orphan_samples(db)
            self.assertGreaterEqual(deleted, 0)
            self.assertEqual(backfill_liftoff(db), 0)

    def test_multi_person_comments_append_without_overwriting(self):
        self.send(0, 0, 0)
        self.send(20000, 25000, 20000)
        brew_id = self.brews()[0]['id']
        with closing(self.store.connect()) as db:
            add_comment(db, brew_id, {'author': '阿明', 'content': '柑橘酸很亮，尾韵甜'})
            add_comment(db, brew_id, {'author': '', 'content': '放凉一点更顺口'})
            for bad in [{'content': ''}, {'content': '   '}, {'author': 'a' * 31, 'content': 'ok'}, {'content': 'x' * 501}]:
                with self.assertRaises(ValueError):
                    add_comment(db, brew_id, bad)
            detail = brew_detail(db, brew_id)
            listed = list_brews(db)[0]
        self.assertEqual(len(detail['comments']), 2)
        self.assertEqual(detail['comments'][0]['author'], '阿明')
        self.assertEqual(detail['comments'][1]['content'], '放凉一点更顺口')
        self.assertEqual(listed['comment_count'], 2)

    def test_smart_prebrew_dose_detection_workflow_and_rinse_rejection(self):
        def steady(weight_cg, uptime, boot='boot-dose'):
            b = bytearray.fromhex(frame(0x0B))
            b[2:5] = (0).to_bytes(3, 'big')
            b[6] = ord('-' if weight_cg < 0 else '+')
            b[7:10] = abs(weight_cg).to_bytes(3, 'big')
            b[10] = ord('+')
            b[11:13] = (0).to_bytes(2, 'big')  # 0.00 g/s steady on scale
            b[-1] = 0
            for x in b[:-1]:
                b[-1] ^= x
            p = {'device_id': 'bookoo-s3-01', 'boot_id': boot, 'scale_address': 'aa:bb:cc:dd:ee:ff', 'dropped': 0,
                 'samples': [{'seq': self.seq, 'uptime_ms': uptime, 'unix_ms': 1794750000000 + uptime,
                              'characteristic': 'ff11', 'raw': b.hex()}]}
            self.seq += 1
            self.store.save(p, 'bookoo-s3-01')

        # 1. Empty bean cup (85g) -> Tare (0g) -> Weigh beans (20.0g steady 1.5s) -> Lift cup (-85g)
        steady(8500, 1000)
        steady(0, 2000)
        steady(2000, 3000)
        steady(2005, 3800)
        steady(2000, 4500)
        with closing(self.store.connect()) as db:
            self.assertEqual(overview(db)['pending_dose']['g'], 20.0)
        steady(-8500, 5500)

        # 2. Put dripper (340g) -> Tare (0g) -> Rinse filter: brief 25g pause then rises to 90g -> rollback to 20.0g!
        steady(34000, 10000)
        steady(0, 11000)
        steady(2500, 12000)
        steady(2500, 13500)  # temporary candidate
        steady(9000, 14500)  # overflow >55g proves rinse water -> must restore 20.0g!
        with closing(self.store.connect()) as db:
            self.assertEqual(overview(db)['pending_dose']['g'], 20.0)

        # 3. Dump rinse water -> Tare -> Dump ground coffee into filter (19.9g steady 1.5s) -> Tare -> Start brew
        steady(-34000, 16000)
        steady(0, 18000)
        steady(1990, 19000)
        steady(1995, 19800)
        steady(1990, 20500)
        with closing(self.store.connect()) as db:
            self.assertEqual(overview(db)['pending_dose']['g'], 19.9)
        steady(0, 22000)

        # Start brewing across a scale reconnect / new boot -> 19.9g survives and auto-fills!
        self.seq = 0
        self.send(0, 0, 500, boot='boot-brew')
        self.send(1000, 3000, 1500, boot='boot-brew')
        self.send(20000, 25000, 20500, boot='boot-brew')
        b = self.brews()[0]
        self.assertEqual(b['dose_g'], 19.9)
        with closing(self.store.connect()) as db:
            self.assertIsNone(overview(db)['pending_dose'])

    def test_official_powder_frame_0x0f_autofills_dose(self):
        p = {'device_id': 'bookoo-s3-01', 'boot_id': 'boot-p', 'scale_address': 'aa:bb:cc:dd:ee:ff', 'dropped': 0,
             'samples': [{'seq': 0, 'uptime_ms': 1000, 'unix_ms': 1794750001000,
                          'characteristic': 'ff11', 'raw': frame(0x0F)}]}  # 18.0g powder frame
        self.store.save(p, 'bookoo-s3-01')
        self.seq = 1
        self.send(0, 0, 2000, boot='boot-p')
        self.send(20000, 24000, 22000, boot='boot-p')
        self.assertEqual(self.brews()[0]['dose_g'], 18.0)

    def test_cleanup_orphan_samples_and_stale_cursor_do_not_hide_next_brew(self):
        # Brew 1 with post-lift tail that creates orphan weight rows past the final brew_point.
        for t, w in [(0, 0), (5000, 12000), (20000, 25000), (22000, -10000), (26000, -10000)]:
            self.send(t, w, t)
        self.send(0, 0, 30000)  # reset timer -> creates orphan sample at tail
        self.assertEqual(len(self.brews()), 1)

        with closing(self.store.connect()) as db:
            before_cursor = db.execute('SELECT last_rowid FROM notebook_cursor WHERE id=1').fetchone()[0]
            deleted = cleanup_orphan_samples(db)
            self.assertGreater(deleted, 0)
            after_cursor = db.execute('SELECT last_rowid FROM notebook_cursor WHERE id=1').fetchone()[0]
            max_rid = db.execute('SELECT COALESCE(MAX(rowid), 0) FROM samples').fetchone()[0]
            self.assertLessEqual(after_cursor, max_rid)
            self.assertLess(after_cursor, before_cursor)

        # Brew 2 reuses the freed SQLite rowids and must still be indexed immediately.
        self.send(0, 0, 40000)
        self.send(1000, 4000, 41000)
        self.send(25000, 28000, 65000)
        self.assertEqual(len(self.brews()), 2)
        self.assertEqual(self.brews()[0]['final_cg'], 28000)

        # Even if notebook_cursor was manually stranded way ahead, Store.save self-heals on next insert.
        self.send(0, 0, 70000)
        with closing(self.store.connect()) as db:
            with db:
                db.execute('UPDATE notebook_cursor SET last_rowid=999999 WHERE id=1')
        self.send(0, 0, 80000)
        self.send(1000, 5000, 81000)
        self.send(30000, 30000, 110000)
        self.assertEqual(len(self.brews()), 3)
        self.assertEqual(self.brews()[0]['final_cg'], 30000)

    def test_short_false_start_carafe_bump_restores_pending_dose_for_real_brew(self):
        def steady(weight_cg, uptime, boot='boot-bump'):
            b = bytearray.fromhex(frame(0x0B))
            b[2:5] = (0).to_bytes(3, 'big')
            b[6] = ord('-' if weight_cg < 0 else '+')
            b[7:10] = abs(weight_cg).to_bytes(3, 'big')
            b[10] = ord('+')
            b[11:13] = (0).to_bytes(2, 'big')
            b[-1] = 0
            for x in b[:-1]:
                b[-1] ^= x
            p = {'device_id': 'bookoo-s3-01', 'boot_id': boot, 'scale_address': 'aa:bb:cc:dd:ee:ff', 'dropped': 0,
                 'samples': [{'seq': self.seq, 'uptime_ms': uptime, 'unix_ms': 1794750000000 + uptime,
                              'characteristic': 'ff11', 'raw': b.hex()}]}
            self.seq += 1
            self.store.save(p, 'bookoo-s3-01')

        # 1. Weigh 16.2g beans cleanly and lift bean cup
        steady(0, 1000)
        steady(1620, 2000)
        steady(1620, 3500)
        steady(-8500, 4200)
        with closing(self.store.connect()) as db:
            self.assertEqual(overview(db)['pending_dose']['g'], 16.2)

        # 2. Place 272g carafe -> impact falsely starts timer for 2.2s, user stops & tares
        self.send(0, 27270, 5000, boot='boot-bump')
        self.send(2200, 30590, 7200, boot='boot-bump')
        self.send(2200, 27270, 9000, boot='boot-bump')  # frozen idle finishes short false-start brew
        steady(0, 10000)  # tare to 0 before real pour

        with closing(self.store.connect()) as db:
            # 16.2g dose must be restored and NOT lost to the 2.2s false start
            self.assertEqual(overview(db)['pending_dose']['g'], 16.2)

        # 3. Start real 150s brew 3 seconds later -> receives 16.2g automatically!
        self.send(100, 500, 13000, boot='boot-bump')
        self.send(150700, 27610, 163700, boot='boot-bump')
        self.send(150700, 27610, 165500, boot='boot-bump')

        brews = self.brews()
        self.assertEqual(len(brews), 2)
        real_brew, false_start = brews[0], brews[1]
        self.assertTrue(false_start['practice'])
        self.assertIsNone(false_start['dose_g'])
        self.assertFalse(real_brew['practice'])
        self.assertEqual(real_brew['dose_g'], 16.2)

