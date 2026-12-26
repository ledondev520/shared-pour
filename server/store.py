"""SQLite-backed telemetry store with connection pooling, batch ingest coalescing, and coherent RAM cache."""
from contextlib import closing
import hashlib
import json
import logging
import re
import time

from server import ai_review, beans, cache_media, latte_art, notebook
from server.protocol import decode

ID = re.compile(r"[A-Za-z0-9_-]{1,64}\Z")
MAC = re.compile(r"(?:[0-9a-f]{2}:){5}[0-9a-f]{2}\Z")


def integer(value, name, maximum=2**63 - 1):
    if type(value) is not int or not 0 <= value <= maximum:
        raise ValueError(f"invalid {name}")
    return value


def validate(payload, device_id):
    if not isinstance(payload, dict) or payload.get("device_id") != device_id:
        raise ValueError("wrong device")
    boot = payload.get("boot_id")
    mac = payload.get("scale_address")
    if not isinstance(boot, str) or not ID.fullmatch(boot):
        raise ValueError("invalid boot_id")
    if not isinstance(mac, str) or not MAC.fullmatch(mac):
        raise ValueError("invalid scale address")
    dropped = integer(payload.get("dropped"), "dropped")
    samples = payload.get("samples")
    if not isinstance(samples, list) or not 1 <= len(samples) <= 100:
        raise ValueError("expected 1..100 samples")
    rows = []
    previous = -1
    for s in samples:
        if not isinstance(s, dict):
            raise ValueError("invalid sample")
        seq = integer(s.get("seq"), "seq")
        if seq <= previous:
            raise ValueError("sequences must increase")
        previous = seq
        uptime = integer(s.get("uptime_ms"), "uptime_ms")
        unix = s.get("unix_ms")
        if unix is not None:
            integer(unix, "unix_ms", 4102444800000)
            if unix < 1704067200000:
                raise ValueError("invalid unix_ms")
        characteristic = s.get("characteristic")
        if characteristic not in ("ff11", "ff12"):
            raise ValueError("invalid characteristic")
        decoded = decode(s.get("raw"))
        canonical = {"scale_address": mac, "uptime_ms": uptime, "unix_ms": unix,
                     "characteristic": characteristic, "raw": s["raw"].lower()}
        fingerprint = hashlib.sha256(json.dumps(canonical, sort_keys=True).encode()).hexdigest()
        rows.append((device_id, boot, seq, mac, uptime, unix, characteristic,
                     canonical["raw"], fingerprint, *decoded.values()))
    return boot, dropped, rows


class Store:
    def __init__(self, path, on_brew_finished=None):
        self.path = str(path)
        self.on_brew_finished = on_brew_finished
        self._pool = cache_media.SQLitePool(self.path, maxsize=6, max_waiters=12)
        self.cache = cache_media.CoherentCache(self._pool)
        self.points_cache = cache_media.ByteLRU(max_entries=64, max_bytes=4 * 1024 * 1024)
        with closing(self.connect()) as db:
            db.execute("PRAGMA journal_mode=WAL")
            db.executescript("""
                CREATE TABLE IF NOT EXISTS samples (
                    device_id TEXT NOT NULL, boot_id TEXT NOT NULL, seq INTEGER NOT NULL,
                    scale_address TEXT NOT NULL, uptime_ms INTEGER NOT NULL, unix_ms INTEGER,
                    characteristic TEXT NOT NULL, raw TEXT NOT NULL, fingerprint TEXT NOT NULL,
                    kind TEXT NOT NULL, timer_ms INTEGER, weight_cg INTEGER, flow_cgps INTEGER,
                    battery_pct INTEGER, event INTEGER, result_centi INTEGER, powder_cg INTEGER,
                    received_ms INTEGER NOT NULL,
                    PRIMARY KEY (device_id, boot_id, seq));
                CREATE TABLE IF NOT EXISTS device_status (
                    device_id TEXT PRIMARY KEY, boot_id TEXT NOT NULL,
                    dropped INTEGER NOT NULL, received_ms INTEGER NOT NULL,
                    last_seq INTEGER);
                CREATE VIEW IF NOT EXISTS readings AS SELECT *, weight_cg / 100.0 AS weight_g,
                    flow_cgps / 100.0 AS flow_gps, powder_cg / 100.0 AS powder_g FROM samples;
            """)
            cols = {r['name'] for r in db.execute("PRAGMA table_info(device_status)")}
            if 'last_seq' not in cols:
                db.execute("ALTER TABLE device_status ADD COLUMN last_seq INTEGER")
            notebook.initialize(db)

    def connect(self):
        return self._pool.acquire()

    def close(self):
        self._pool.close_all()

    def bump(self) -> int:
        return self._pool.bump()

    def stamp(self) -> tuple[int, int, int, int, int]:
        return self._pool.stamp()

    def wait_for_change(self, prev_gen: int, timeout_s: float) -> bool:
        return self._pool.wait_for_change(prev_gen, timeout_s)

    def cached_list_brews(self, db, space_id: int = 0) -> list[dict]:
        sid = int(space_id)
        ckey = f'brews:{sid}'
        hit = self.cache.get_obj(ckey)
        if hit is not None:
            if not any(b['status'] == 'running' for b in hit):
                return hit
            hit2 = self.cache.get_obj(ckey, max_age_s=1.0)
            if hit2 is not None:
                return hit2
        stamp = self.stamp()
        res = notebook.list_brews(db, space_id=sid)
        self.cache.set_obj(ckey, res, stamp)
        return res

    def cached_list_beans(self, db, space_id: int = 0) -> list[dict]:
        sid = int(space_id)
        ckey = f'beans:{sid}'
        hit = self.cache.get_obj(ckey)
        if hit is not None:
            if not any(b['ai_status'] == 'pending' or b['art_status'] == 'pending' for b in hit):
                return hit
            hit2 = self.cache.get_obj(ckey, max_age_s=1.0)
            if hit2 is not None:
                return hit2
        stamp = self.stamp()
        res = beans.list_beans(db, db_path=self.path, space_id=sid)
        self.cache.set_obj(ckey, res, stamp)
        return res

    def cached_list_latte_arts(self, db, client_id: str = "", space_id: int = 0) -> list[dict]:
        return latte_art.list_latte_arts(db, client_id=client_id, db_path=self.path, space_id=int(space_id))

    def cached_advisor(self, db, space_id: int = 0) -> dict | None:
        sid = int(space_id)
        ckey = f'advisor:{sid}'
        hit = self.cache.get_obj(ckey)
        if hit is not None:
            return None if hit is False else hit
        stamp = self.stamp()
        adv_key = 'bean_advisor' if sid == 0 else f'bean_advisor:{sid}'
        adv = ai_review.read_kv(db, adv_key)
        self.cache.set_obj(ckey, False if adv is None else adv, stamp)
        return adv

    def cached_overview(self, db, space_id: int = 0) -> dict:
        sid = int(space_id)
        ckey = f'overview:{sid}'
        hit = self.cache.get_obj(ckey)
        if hit is not None:
            volatile = bool(hit['running_brew_id'] or hit['pending_ai'] or hit['pending_dose'])
            if not volatile or self.cache.get_obj(ckey, max_age_s=1.0) is not None:
                out = dict(hit)
                out['now_ms'] = int(time.time() * 1000)
                return out
        stamp = self.stamp()
        ov = notebook.overview(db, db_path=self.path, bean_list=self.cached_list_beans(db, space_id=sid), space_id=sid)
        self.cache.set_obj(ckey, ov, stamp)
        out = dict(ov)
        out['now_ms'] = int(time.time() * 1000)
        return out

    def current_versions(self, db, space_id: int = 0) -> dict:
        return dict(self.cached_overview(db, space_id=space_id)['versions'])

    def save(self, payload, device_id):
        boot, dropped, rows = validate(payload, device_id)
        now = time.time_ns() // 1000000
        db = self.connect()
        finished = []
        try:
            with db:
                db.execute("BEGIN IMMEDIATE")
                status_row = db.execute("SELECT boot_id, last_seq FROM device_status WHERE device_id=?", (device_id,)).fetchone()
                prev_boot = status_row['boot_id'] if status_row else None
                prev_last_seq = status_row['last_seq'] if (status_row and prev_boot == boot) else None

                state_row = db.execute("SELECT value FROM brew_state WHERE device_id=?", (device_id,)).fetchone()
                state = json.loads(state_row['value']) if state_row else {}
                same_boot = state.get('boot') == boot
                active = state.get('brew') if same_boot else None
                locked = bool(state.get('locked')) if same_boot else False
                frozen_idle = bool(state.get('frozen_idle')) if same_boot else False
                prev_timer = state.get('timer') if same_boot else None
                pending_baseline = state.get('baseline') if same_boot else None
                if same_boot:
                    dose_trk = dict(state.get('dose_trk') or {})
                else:
                    kept_pend = notebook.get_pending_dose(state, now)
                    dose_trk = {'pending': kept_pend} if kept_pend else {}
                dose_dirty = False
                latest_weight_live = None
                first_inserted_rowid = None

                def insert_sample(full_row, checked: bool = False):
                    nonlocal first_inserted_rowid
                    if not checked:
                        existing = db.execute("SELECT fingerprint FROM samples WHERE device_id=? AND boot_id=? AND seq=?", full_row[:3]).fetchone()
                        if existing:
                            if existing[0] != full_row[8]:
                                raise ValueError("sequence reused with different data")
                            return 0
                    cur = db.execute("INSERT INTO samples VALUES (" + ",".join(["?"] * 18) + ")", full_row)
                    if first_inserted_rowid is None or cur.lastrowid < first_inserted_rowid:
                        first_inserted_rowid = cur.lastrowid
                    return 1

                inserted = 0
                skipped_idle = False
                for row in rows:
                    seq = row[2]
                    old = db.execute("SELECT fingerprint FROM samples WHERE device_id=? AND boot_id=? AND seq=?", row[:3]).fetchone()
                    if old:
                        if old[0] != row[8]:
                            raise ValueError("sequence reused with different data")
                        continue
                    if prev_last_seq is not None and seq <= prev_last_seq:
                        continue

                    kind = row[9]
                    timer_ms = row[10]
                    if kind == 'weight':
                        latest_weight_live = (timer_ms, row[11], row[12], row[13], now)
                        reset = prev_timer is not None and timer_ms < prev_timer
                        if reset:
                            if active:
                                inserted += insert_sample((*row, now), checked=True)
                                active = None
                                locked = False
                                frozen_idle = False
                                pending_baseline = None
                                prev_timer = timer_ms
                                continue
                            frozen_idle = False
                        if not active and timer_ms == 0:
                            notebook.track_prebrew_dose(
                                dose_trk, kind='weight', timer_ms=0, weight_cg=row[11],
                                flow_cgps=row[12], powder_cg=None, uptime_ms=row[4], now_ms=now,
                            )
                            dose_dirty = True
                            pending_baseline = [*row, now]
                            prev_timer = 0
                            skipped_idle = True
                            continue
                        if active and locked and prev_timer is not None and timer_ms >= prev_timer:
                            prev_timer = timer_ms
                            skipped_idle = True
                            continue
                        if frozen_idle and prev_timer is not None and timer_ms == prev_timer:
                            skipped_idle = True
                            continue
                        if prev_timer is not None and timer_ms != prev_timer:
                            frozen_idle = False

                    if pending_baseline is not None:
                        inserted += insert_sample(tuple(pending_baseline), checked=False)
                        pending_baseline = None
                    inserted += insert_sample((*row, now), checked=True)
                    if kind == 'weight':
                        if not active and prev_timer is not None and timer_ms > prev_timer:
                            active = -1
                        prev_timer = timer_ms
                    elif kind == 'event' and row[14] == 1:
                        active = -1
                        prev_timer = timer_ms

                if latest_weight_live is not None:
                    notebook.update_live(db, device_id, *latest_weight_live)

                max_seq = max(prev_last_seq, rows[-1][2]) if prev_last_seq is not None else rows[-1][2]
                db.execute("""
                    INSERT INTO device_status(device_id, boot_id, dropped, received_ms, last_seq)
                    VALUES (?,?,?,?,?)
                    ON CONFLICT(device_id) DO UPDATE SET
                        boot_id=excluded.boot_id, dropped=excluded.dropped,
                        received_ms=excluded.received_ms, last_seq=excluded.last_seq
                """, (device_id, boot, dropped, now, max_seq))

                if inserted:
                    if first_inserted_rowid is not None:
                        db.execute(
                            "UPDATE notebook_cursor SET last_rowid = MIN(last_rowid, ?) WHERE id=1",
                            (first_inserted_rowid - 1,),
                        )
                    if dose_dirty:
                        pre = dict(state)
                        pre['dose_trk'] = dose_trk
                        db.execute('INSERT INTO brew_state VALUES (?,?) ON CONFLICT(device_id) DO UPDATE SET value=excluded.value',
                                   (device_id, json.dumps(pre)))
                        dose_dirty = False
                    finished = notebook.index_samples(db)

                if skipped_idle or dose_dirty or (pending_baseline is not None and not inserted) or (not inserted and not state):
                    fresh_row = db.execute("SELECT value FROM brew_state WHERE device_id=?", (device_id,)).fetchone()
                    fresh = json.loads(fresh_row['value']) if fresh_row else {}
                    if fresh.get('boot') != boot:
                        fresh = {'boot': boot}
                    if not inserted and dose_dirty:
                        fresh['dose_trk'] = dose_trk
                    if pending_baseline is not None:
                        fresh['baseline'] = pending_baseline
                        fresh['timer'] = 0
                        fresh['uptime'] = pending_baseline[4]
                        fresh['brew'] = None
                        fresh['locked'] = False
                        fresh['frozen_idle'] = False
                    else:
                        fresh.pop('baseline', None)
                        if skipped_idle:
                            fresh['timer'] = prev_timer
                            fresh['uptime'] = rows[-1][4]
                    db.execute('INSERT INTO brew_state VALUES (?,?) ON CONFLICT(device_id) DO UPDATE SET value=excluded.value',
                               (device_id, json.dumps(fresh)))
            result = {"boot_id": boot, "last_seq": rows[-1][2], "accepted": len(rows), "inserted": inserted}
        finally:
            db.close()
        self.bump()
        if finished and self.on_brew_finished:
            for bid in finished:
                try:
                    self.on_brew_finished(bid)
                except Exception:
                    logging.exception("post-brew hook failed for brew %s", bid)
        return result
