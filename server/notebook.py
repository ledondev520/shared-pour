"""Derive brew sessions from timer progress, trim post-lift tails, and store tasting comments."""
import hashlib
import json
import math
from pathlib import Path
import time

from server import ai_review, beans, cache_media, decisions, latte_art, sensory, spaces, usage_ledger

_UNSET = object()

MIN_LIFT_TIMER_MS = 5000
MIN_POUR_PEAK_CG = 3000
LIFT_DROP_CG = 5000
LIFT_HOLD_MS = 3000
PRE_LIFT_JUMP_CG = 200
PRE_LIFT_WINDOW_MS = 1000
PRESS_MIN_TIMER_MS = 10000
PRESS_DETECT_WINDOW_MS = 600
PRESS_REWIND_WINDOW_MS = 1200
PRESS_MIN_JUMP_CG = 300
PRESS_MIN_RATE_CGPS = 2200
PRESS_LEADIN_STEP_CG = 25
PRESS_MIN_TOTAL_CG = 300

DOSE_MIN_CG = 500
DOSE_MAX_CG = 4500
DOSE_ZERO_CG = 150
DOSE_OVERFLOW_CG = 5500
DOSE_STABLE_MS = 1200
DOSE_JITTER_CG = 40
DOSE_MAX_FLOW_CGPS = 100
DOSE_TTL_MS = 900_000
PRACTICE_MIN_DURATION_MS = 15000

TASTE_FEEDBACK_LABELS = {
    '': '',
    'sour_weak': '偏酸 / 淡',
    'balanced': '均衡刚好',
    'bitter_astringent': '偏苦 / 涩',
}


def _clear_plateau(trk):
    for k in ('plat_u', 'plat_min', 'plat_max', 'plat_last'):
        trk.pop(k, None)


def track_prebrew_dose(trk, *, kind, timer_ms, weight_cg, flow_cgps, powder_cg, uptime_ms, now_ms):
    """Detect coffee dose (5-45g) from official 0x0F powder frames or pre-brew tared plateaus."""
    if not isinstance(trk, dict):
        trk = {}
    if kind == 'powder' and powder_cg is not None and DOSE_MIN_CG <= powder_cg <= DOSE_MAX_CG:
        trk['pending'] = {'g': round(powder_cg / 100.0, 1), 'at_ms': int(now_ms), 'source': 'powder'}
        trk['locked_arm'] = False
        trk.pop('prev_pending', None)
        _clear_plateau(trk)
        return trk
    if kind != 'weight' or timer_ms != 0 or weight_cg is None:
        return trk

    pending = trk.get('pending')
    if pending and int(now_ms) - int(pending.get('at_ms') or 0) > DOSE_TTL_MS:
        trk.pop('pending', None)
        trk.pop('prev_pending', None)
        trk['locked_arm'] = False

    w = int(weight_cg)
    u = int(uptime_ms)
    fl = abs(int(flow_cgps)) if flow_cgps is not None else 0

    if abs(w) <= DOSE_ZERO_CG:
        trk['armed'] = True
        trk['locked_arm'] = False
        trk.pop('prev_pending', None)
        _clear_plateau(trk)
        return trk

    if w < -DOSE_ZERO_CG:
        trk['armed'] = False
        trk['locked_arm'] = False
        trk.pop('prev_pending', None)
        _clear_plateau(trk)
        return trk

    if w >= DOSE_OVERFLOW_CG:
        if trk.get('locked_arm'):
            prev = trk.pop('prev_pending', None)
            if prev:
                trk['pending'] = prev
            else:
                trk.pop('pending', None)
            trk['locked_arm'] = False
        trk['armed'] = False
        _clear_plateau(trk)
        return trk

    if not trk.get('armed'):
        _clear_plateau(trk)
        return trk

    if DOSE_MIN_CG <= w <= DOSE_MAX_CG and fl <= DOSE_MAX_FLOW_CGPS:
        plat_u = trk.get('plat_u')
        if plat_u is None or u < plat_u:
            trk['plat_u'] = u
            trk['plat_min'] = w
            trk['plat_max'] = w
            trk['plat_last'] = w
        else:
            pmin = min(trk['plat_min'], w)
            pmax = max(trk['plat_max'], w)
            if pmax - pmin > DOSE_JITTER_CG:
                trk['plat_u'] = u
                trk['plat_min'] = w
                trk['plat_max'] = w
                trk['plat_last'] = w
            else:
                trk['plat_min'] = pmin
                trk['plat_max'] = pmax
                trk['plat_last'] = w
                if u - plat_u >= DOSE_STABLE_MS:
                    if not trk.get('locked_arm'):
                        trk['prev_pending'] = trk.get('pending')
                        trk['locked_arm'] = True
                    trk['pending'] = {'g': round(w / 100.0, 1), 'at_ms': int(now_ms), 'source': 'scale'}
    else:
        _clear_plateau(trk)
    return trk


def get_pending_dose(state, now_ms):
    trk = (state or {}).get('dose_trk') or {}
    pend = trk.get('pending')
    if not isinstance(pend, dict) or pend.get('g') is None:
        return None
    if int(now_ms) - int(pend.get('at_ms') or 0) > DOSE_TTL_MS:
        return None
    return pend


def consume_pending_dose(state, now_ms):
    pend = get_pending_dose(state, now_ms)
    trk = (state or {}).get('dose_trk')
    if isinstance(trk, dict):
        trk.pop('pending', None)
        trk.pop('prev_pending', None)
        trk['locked_arm'] = False
        trk['armed'] = False
        _clear_plateau(trk)
    return float(pend['g']) if pend else None


def _ensure_column(db, table, column, definition):
    cols = {r['name'] for r in db.execute(f'PRAGMA table_info({table})')}
    if column not in cols:
        db.execute(f'ALTER TABLE {table} ADD COLUMN {column} {definition}')


def initialize(db):
    db.executescript('''
        CREATE TABLE IF NOT EXISTS brews (
            id INTEGER PRIMARY KEY, device_id TEXT NOT NULL, started_ms INTEGER NOT NULL,
            last_received_ms INTEGER NOT NULL, duration_ms INTEGER NOT NULL DEFAULT 0,
            final_cg INTEGER, status TEXT NOT NULL DEFAULT 'running',
            partial INTEGER NOT NULL DEFAULT 0, has_gap INTEGER NOT NULL DEFAULT 0,
            liked INTEGER NOT NULL DEFAULT 0, notes TEXT NOT NULL DEFAULT '',
            bean TEXT NOT NULL DEFAULT '', dose_g REAL, temp_c REAL,
            trimmed INTEGER NOT NULL DEFAULT 0,
            bean_id INTEGER);
        CREATE TABLE IF NOT EXISTS beans (
            id INTEGER PRIMARY KEY, name TEXT NOT NULL DEFAULT '', roaster TEXT NOT NULL DEFAULT '',
            origin TEXT NOT NULL DEFAULT '', variety TEXT NOT NULL DEFAULT '', process TEXT NOT NULL DEFAULT '',
            roast_level TEXT NOT NULL DEFAULT '', roast_date TEXT NOT NULL DEFAULT '', notes TEXT NOT NULL DEFAULT '',
            weight_g REAL, recipe_json TEXT NOT NULL DEFAULT '{}', recipe_note TEXT NOT NULL DEFAULT '',
            image_ext TEXT NOT NULL DEFAULT '', ai_status TEXT NOT NULL DEFAULT 'idle', ai_error TEXT NOT NULL DEFAULT '',
            art_ext TEXT NOT NULL DEFAULT '', art_status TEXT NOT NULL DEFAULT 'idle', art_error TEXT NOT NULL DEFAULT '',
            art_summary TEXT NOT NULL DEFAULT '', show_art INTEGER NOT NULL DEFAULT 1,
            active INTEGER NOT NULL DEFAULT 0, created_ms INTEGER NOT NULL, updated_ms INTEGER NOT NULL);
        CREATE TABLE IF NOT EXISTS brew_points (
            brew_id INTEGER NOT NULL, sample_id INTEGER NOT NULL UNIQUE,
            PRIMARY KEY (brew_id, sample_id));
        CREATE TABLE IF NOT EXISTS brew_comments (
            id INTEGER PRIMARY KEY, brew_id INTEGER NOT NULL,
            author TEXT NOT NULL DEFAULT '', content TEXT NOT NULL,
            created_ms INTEGER NOT NULL,
            ai_reply TEXT NOT NULL DEFAULT '',
            ai_reply_status TEXT NOT NULL DEFAULT 'idle',
            ai_reply_ms INTEGER NOT NULL DEFAULT 0,
            image_ext TEXT NOT NULL DEFAULT '',
            guide_ext TEXT NOT NULL DEFAULT '',
            guide_status TEXT NOT NULL DEFAULT 'idle',
            guide_caption TEXT NOT NULL DEFAULT '',
            guide_error TEXT NOT NULL DEFAULT '');
        CREATE INDEX IF NOT EXISTS idx_brew_comments_brew ON brew_comments(brew_id, id);
        CREATE TABLE IF NOT EXISTS brew_state (device_id TEXT PRIMARY KEY, value TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS notebook_cursor (id INTEGER PRIMARY KEY CHECK(id=1), last_rowid INTEGER NOT NULL);
        CREATE TABLE IF NOT EXISTS device_live (
            device_id TEXT PRIMARY KEY, timer_ms INTEGER, weight_cg INTEGER,
            flow_cgps INTEGER, battery_pct INTEGER, received_ms INTEGER NOT NULL);
        CREATE TABLE IF NOT EXISTS brew_reviews (
            brew_id INTEGER PRIMARY KEY,
            status TEXT NOT NULL DEFAULT 'idle',
            model TEXT NOT NULL DEFAULT '',
            effort TEXT NOT NULL DEFAULT '',
            summary TEXT NOT NULL DEFAULT '',
            diagnosis_json TEXT NOT NULL DEFAULT '[]',
            next_steps_json TEXT NOT NULL DEFAULT '[]',
            coaching_json TEXT NOT NULL DEFAULT '{}',
            error TEXT NOT NULL DEFAULT '',
            run_count INTEGER NOT NULL DEFAULT 0,
            input_tokens INTEGER NOT NULL DEFAULT 0,
            output_tokens INTEGER NOT NULL DEFAULT 0,
            updated_ms INTEGER NOT NULL DEFAULT 0);
        CREATE TABLE IF NOT EXISTS ai_daily_usage (
            day TEXT PRIMARY KEY,
            count INTEGER NOT NULL DEFAULT 0);
        CREATE TABLE IF NOT EXISTS kv_cache (
            key TEXT PRIMARY KEY,
            value TEXT NOT NULL,
            updated_ms INTEGER NOT NULL);
        CREATE TABLE IF NOT EXISTS guests (
            client_id TEXT PRIMARY KEY,
            nickname TEXT NOT NULL DEFAULT '',
            updated_ms INTEGER NOT NULL DEFAULT 0);
        CREATE INDEX IF NOT EXISTS idx_brews_order ON brews(started_ms DESC, id DESC);
        CREATE INDEX IF NOT EXISTS idx_brews_bean ON brews(bean_id);
        CREATE INDEX IF NOT EXISTS idx_beans_active ON beans(active DESC, updated_ms DESC);
        INSERT OR IGNORE INTO notebook_cursor VALUES (1,0);
    ''')
    _ensure_column(db, 'brews', 'trimmed', 'INTEGER NOT NULL DEFAULT 0')
    _ensure_column(db, 'brews', 'bean_id', 'INTEGER')
    _ensure_column(db, 'brews', 'temp_c', 'REAL')
    _ensure_column(db, 'brews', 'grind_eval', "TEXT NOT NULL DEFAULT ''")
    _ensure_column(db, 'brews', 'grind_source', "TEXT NOT NULL DEFAULT ''")
    _ensure_column(db, 'brews', 'taste_feedback', "TEXT NOT NULL DEFAULT ''")
    _ensure_column(db, 'brews', 'source', "TEXT NOT NULL DEFAULT 'scale'")
    _ensure_column(db, 'brews', 'manual_points_json', "TEXT NOT NULL DEFAULT ''")
    _ensure_column(db, 'beans', 'weight_g', 'REAL')
    _ensure_column(db, 'beans', 'used_offset_g', 'REAL NOT NULL DEFAULT 0')
    _ensure_column(db, 'beans', 'recipe_note', "TEXT NOT NULL DEFAULT ''")
    _ensure_column(db, 'beans', 'art_ext', "TEXT NOT NULL DEFAULT ''")
    _ensure_column(db, 'beans', 'art_status', "TEXT NOT NULL DEFAULT 'idle'")
    _ensure_column(db, 'beans', 'art_error', "TEXT NOT NULL DEFAULT ''")
    _ensure_column(db, 'beans', 'art_summary', "TEXT NOT NULL DEFAULT ''")
    _ensure_column(db, 'beans', 'show_art', 'INTEGER NOT NULL DEFAULT 1')
    _ensure_column(db, 'beans', 'freshness_stage', "TEXT NOT NULL DEFAULT ''")
    _ensure_column(db, 'beans', 'card_hint', "TEXT NOT NULL DEFAULT ''")
    _ensure_column(db, 'brew_comments', 'ai_reply', "TEXT NOT NULL DEFAULT ''")
    _ensure_column(db, 'brew_comments', 'ai_reply_status', "TEXT NOT NULL DEFAULT 'idle'")
    _ensure_column(db, 'brew_comments', 'ai_reply_ms', 'INTEGER NOT NULL DEFAULT 0')
    _ensure_column(db, 'brew_comments', 'image_ext', "TEXT NOT NULL DEFAULT ''")
    _ensure_column(db, 'brew_comments', 'guide_ext', "TEXT NOT NULL DEFAULT ''")
    _ensure_column(db, 'brew_comments', 'guide_status', "TEXT NOT NULL DEFAULT 'idle'")
    _ensure_column(db, 'brew_comments', 'guide_caption', "TEXT NOT NULL DEFAULT ''")
    _ensure_column(db, 'brew_comments', 'guide_error', "TEXT NOT NULL DEFAULT ''")
    _ensure_column(db, 'brew_comments', 'taste_tag', "TEXT NOT NULL DEFAULT ''")
    _ensure_column(db, 'brew_comments', 'grind_eval', "TEXT NOT NULL DEFAULT ''")
    _ensure_column(db, 'brew_comments', 'parent_id', 'INTEGER')
    _ensure_column(db, 'brew_comments', 'client_id', "TEXT NOT NULL DEFAULT ''")
    db.execute("UPDATE brew_comments SET client_id='' WHERE client_id IS NULL")
    db.execute('CREATE INDEX IF NOT EXISTS idx_brew_comments_parent ON brew_comments(parent_id, id)')
    db.execute('CREATE INDEX IF NOT EXISTS idx_brew_comments_client ON brew_comments(client_id)')
    db.execute("CREATE INDEX IF NOT EXISTS idx_brew_comments_legacy ON brew_comments(author) WHERE client_id = ''")
    db.execute('CREATE INDEX IF NOT EXISTS idx_brews_bean_dose ON brews(bean_id, dose_g) WHERE bean_id IS NOT NULL')
    db.execute('CREATE INDEX IF NOT EXISTS idx_brews_liked_bean ON brews(bean_id, started_ms DESC) WHERE liked = 1')
    _ensure_column(db, 'brew_reviews', 'coaching_json', "TEXT NOT NULL DEFAULT '{}'")
    _ensure_column(db, 'brew_reviews', 'triage_json', "TEXT NOT NULL DEFAULT '{}'")
    usage_ledger.initialize_table(db)
    latte_art.initialize(db)
    spaces.initialize(db)
    sensory.initialize(db)
    with db:
        index_samples(db)


def detect_liftoff(points):
    """Return (cutoff_timer_ms, cutoff_weight_cg, cutoff_sample_id) if brew ended with cup lift-off."""
    weighted = [p for p in points if p['w'] is not None]
    if len(weighted) < 2:
        return None
    post_start = [p for p in weighted if p['t'] >= MIN_LIFT_TIMER_MS]
    if not post_start:
        return None
    peak_w = max(p['w'] for p in post_start)
    if peak_w < MIN_POUR_PEAK_CG:
        return None
    threshold = peak_w - LIFT_DROP_CG
    if weighted[-1]['w'] > threshold:
        return None
    k = None
    for i in range(len(weighted) - 1, -1, -1):
        if weighted[i]['t'] >= MIN_LIFT_TIMER_MS and weighted[i]['w'] >= threshold:
            k = i
            break
    if k is None:
        return None
    j = k
    cutoff_limit = weighted[k]['t'] - PRE_LIFT_WINDOW_MS
    while j > 0 and weighted[j]['t'] >= cutoff_limit and abs(weighted[j]['w'] - weighted[j - 1]['w']) > PRE_LIFT_JUMP_CG:
        j -= 1
    chosen = weighted[j]
    return chosen['t'], chosen['w'], chosen.get('sample_id')


def detect_tail_press(points):
    """Return (cutoff_timer_ms, cutoff_weight_cg, cutoff_sample_id) if brew ended with a stop-button finger press spike."""
    weighted = [p for p in points if p['w'] is not None]
    if len(weighted) < 4:
        return None
    last_t = weighted[-1]['t']
    if last_t < PRESS_MIN_TIMER_MS:
        return None
    impulse_idx = None
    for i in range(len(weighted) - 1, 0, -1):
        if weighted[i]['t'] < last_t - PRESS_DETECT_WINDOW_MS:
            break
        dt = max(50, weighted[i]['t'] - weighted[i - 1]['t'])
        dw = weighted[i]['w'] - weighted[i - 1]['w']
        if dw >= PRESS_MIN_JUMP_CG and (dw * 1000) / dt >= PRESS_MIN_RATE_CGPS:
            impulse_idx = i
            break
    if impulse_idx is None:
        return None
    j = impulse_idx - 1
    rewind_floor = last_t - PRESS_REWIND_WINDOW_MS
    while j > 0 and weighted[j]['t'] >= rewind_floor:
        if weighted[j]['w'] - weighted[j - 1]['w'] >= PRESS_LEADIN_STEP_CG:
            j -= 1
        else:
            break
    if weighted[j]['w'] < MIN_POUR_PEAK_CG:
        return None
    if weighted[-1]['w'] - weighted[j]['w'] < PRESS_MIN_TOTAL_CG:
        return None
    chosen = weighted[j]
    return chosen['t'], chosen['w'], chosen.get('sample_id')


def settle_brew_liftoff(db, brew_id):
    """Trim sustained cup-lift negative tail or stop-button press spike and persist clean duration/weight."""
    rows = [dict(r) for r in db.execute('''
        SELECT p.sample_id, s.timer_ms AS t, s.weight_cg AS w
        FROM brew_points p JOIN samples s ON s.rowid=p.sample_id
        WHERE p.brew_id=? ORDER BY s.timer_ms, p.sample_id
    ''', (brew_id,))]
    cutoff = detect_liftoff(rows)
    if cutoff:
        prefix = [r for r in rows if r['t'] <= cutoff[0]]
        press_cut = detect_tail_press(prefix)
        if press_cut:
            cutoff = press_cut
    else:
        cutoff = detect_tail_press(rows)
    if not cutoff:
        return False
    cut_t, cut_w, _ = cutoff
    db.execute("UPDATE brews SET duration_ms=?, final_cg=?, status='finished', trimmed=1 WHERE id=?",
               (cut_t, cut_w, brew_id))
    db.execute('''
        DELETE FROM brew_points WHERE brew_id=? AND sample_id IN (
            SELECT p.sample_id FROM brew_points p JOIN samples s ON s.rowid=p.sample_id
            WHERE p.brew_id=? AND s.timer_ms > ?
        )
    ''', (brew_id, brew_id, cut_t))
    db.execute("DELETE FROM kv_cache WHERE key=?", (f'share_card:{int(brew_id)}',))
    return True


def backfill_liftoff(db):
    """Retroactively trim lift-off tails on all finished/interrupted brews; returns count updated."""
    updated = 0
    with db:
        for r in db.execute("SELECT id FROM brews WHERE status != 'running'").fetchall():
            if settle_brew_liftoff(db, r['id']):
                updated += 1
    return updated


def cleanup_orphan_samples(db):
    """Delete unreferenced historical samples (idle/post-lift) while preserving all brew points & live state."""
    with db:
        for st in db.execute('SELECT device_id, boot_id FROM device_status').fetchall():
            mx = db.execute('SELECT max(seq) FROM samples WHERE device_id=? AND boot_id=?',
                            (st['device_id'], st['boot_id'])).fetchone()[0]
            if mx is not None:
                db.execute('UPDATE device_status SET last_seq=max(COALESCE(last_seq,-1), ?) WHERE device_id=?',
                           (mx, st['device_id']))
        last = db.execute('''
            SELECT device_id, timer_ms, weight_cg, flow_cgps, battery_pct, received_ms
            FROM samples WHERE kind='weight' ORDER BY rowid DESC LIMIT 1
        ''').fetchone()
        if last:
            db.execute('''
                INSERT INTO device_live VALUES (?,?,?,?,?,?)
                ON CONFLICT(device_id) DO UPDATE SET
                    timer_ms=excluded.timer_ms, weight_cg=excluded.weight_cg,
                    flow_cgps=excluded.flow_cgps, battery_pct=excluded.battery_pct,
                    received_ms=excluded.received_ms
                WHERE excluded.received_ms >= device_live.received_ms
            ''', tuple(last))
        cur = db.execute('''
            DELETE FROM samples
            WHERE rowid NOT IN (SELECT sample_id FROM brew_points)
              AND kind = 'weight'
        ''')
        deleted = cur.rowcount
        # SQLite reuses freed tail rowids on non-AUTOINCREMENT tables; keep cursor & state in sync.
        max_rid = db.execute('SELECT COALESCE(MAX(rowid), 0) FROM samples').fetchone()[0]
        db.execute('UPDATE notebook_cursor SET last_rowid = MIN(last_rowid, ?) WHERE id=1', (max_rid,))
        for row in db.execute('SELECT device_id, value FROM brew_state').fetchall():
            st = json.loads(row['value'])
            sid = st.get('sample_id')
            if sid is not None and not db.execute('SELECT 1 FROM samples WHERE rowid=?', (sid,)).fetchone():
                st.pop('sample_id', None)
                db.execute('UPDATE brew_state SET value=? WHERE device_id=?', (json.dumps(st), row['device_id']))
    return deleted


def update_live(db, device_id, timer_ms, weight_cg, flow_cgps, battery_pct, received_ms):
    db.execute('''
        INSERT INTO device_live VALUES (?,?,?,?,?,?)
        ON CONFLICT(device_id) DO UPDATE SET
            timer_ms=excluded.timer_ms, weight_cg=excluded.weight_cg,
            flow_cgps=excluded.flow_cgps, battery_pct=excluded.battery_pct,
            received_ms=excluded.received_ms
    ''', (device_id, timer_ms, weight_cg, flow_cgps, battery_pct, received_ms))


def index_samples(db):
    cursor = db.execute('SELECT last_rowid FROM notebook_cursor WHERE id=1').fetchone()[0]
    states = {r['device_id']: json.loads(r['value']) for r in db.execute('SELECT * FROM brew_state')}
    finished_ids = []
    latest_live: dict[str, tuple] = {}
    pending_running: dict[int, tuple] = {}

    def flush_running(bid=None):
        if bid is None:
            for k, vals in list(pending_running.items()):
                db.execute(
                    "UPDATE brews SET duration_ms=?,final_cg=COALESCE(?, final_cg),status='running',last_received_ms=? WHERE id=?",
                    (*vals, k),
                )
            pending_running.clear()
        elif bid in pending_running:
            vals = pending_running.pop(bid)
            db.execute(
                "UPDATE brews SET duration_ms=?,final_cg=COALESCE(?, final_cg),status='running',last_received_ms=? WHERE id=?",
                (*vals, bid),
            )

    def mark_finished(bid):
        if bid and bid not in finished_ids:
            finished_ids.append(bid)

    def release_or_restore_auto_dose(st, bid):
        saved = st.pop('auto_dose', None)
        if not saved or not bid:
            return
        row = db.execute('SELECT duration_ms, final_cg, dose_g FROM brews WHERE id=?', (bid,)).fetchone()
        if not row:
            return
        if row['duration_ms'] < PRACTICE_MIN_DURATION_MS or (row['final_cg'] or 0) <= 0:
            trk = st.setdefault('dose_trk', {})
            cur_pend = trk.get('pending')
            if not cur_pend or int(cur_pend.get('at_ms') or 0) < int(saved.get('at_ms') or 0):
                trk['pending'] = saved
            if row['dose_g'] is not None and abs(float(row['dose_g']) - float(saved['g'])) < 1e-6:
                db.execute('UPDATE brews SET dose_g=NULL WHERE id=?', (bid,))

    for r in db.execute('SELECT rowid AS sample_id,* FROM samples WHERE rowid>? ORDER BY rowid', (cursor,)).fetchall():
        cursor = r['sample_id']
        if r['kind'] == 'weight':
            latest_live[r['device_id']] = (
                r['timer_ms'], r['weight_cg'], r['flow_cgps'], r['battery_pct'], r['received_ms']
            )
        if r['kind'] not in ('weight', 'event', 'powder'):
            continue
        device = r['device_id']
        s = states.get(device, {})
        if r['kind'] == 'powder':
            dose_trk = track_prebrew_dose(
                s.get('dose_trk') or {}, kind='powder', timer_ms=0, weight_cg=None,
                flow_cgps=None, powder_cg=r['powder_cg'], uptime_ms=r['uptime_ms'], now_ms=r['received_ms'],
            )
            s['dose_trk'] = dose_trk
            states[device] = s
            continue
        if s and s.get('boot') != r['boot_id']:
            if s.get('brew') and not s.get('locked'):
                flush_running(s['brew'])
                if settle_brew_liftoff(db, s['brew']):
                    mark_finished(s['brew'])
                else:
                    db.execute("UPDATE brews SET status='interrupted',has_gap=1 WHERE id=? AND status='running'", (s['brew'],))
                release_or_restore_auto_dose(s, s['brew'])
            kept_pend = get_pending_dose(s, r['received_ms'])
            s = {'dose_trk': {'pending': kept_pend}} if kept_pend else {}
        previous = s.get('timer')
        timer = r['timer_ms']
        active = s.get('brew')
        locked = bool(s.get('locked'))
        frozen_idle = bool(s.get('frozen_idle'))
        reset = previous is not None and timer < previous
        if reset and active:
            if not locked:
                flush_running(active)
                if settle_brew_liftoff(db, active):
                    mark_finished(active)
                else:
                    if db.execute("UPDATE brews SET status='finished' WHERE id=? AND status='running'", (active,)).rowcount:
                        mark_finished(active)
            release_or_restore_auto_dose(s, active)
            active = None
            locked = False
            s.pop('peak_w', None)
            s.pop('drop_since', None)
        if reset or (previous is not None and timer != previous):
            frozen_idle = False
        if not active and r['kind'] == 'weight' and timer == 0:
            s['dose_trk'] = track_prebrew_dose(
                s.get('dose_trk') or {}, kind='weight', timer_ms=0, weight_cg=r['weight_cg'],
                flow_cgps=r['flow_cgps'], powder_cg=None, uptime_ms=r['uptime_ms'], now_ms=r['received_ms'],
            )
        if locked and active:
            # Post-lift dead tail while user forgot to stop timer: ignore until timer resets.
            s.update(boot=r['boot_id'], timer=timer, uptime=r['uptime_ms'],
                     brew=active, locked=True, frozen_idle=False, sample_id=r['sample_id'])
            states[device] = s
            continue
        explicit_start = r['kind'] == 'event' and r['event'] == 1
        explicit_stop = r['kind'] == 'event' and r['event'] == 0
        rising = r['kind'] == 'weight' and previous is not None and timer > previous
        if explicit_start or rising:
            frozen_idle = False
        if not active and (explicit_start or rising):
            stamp = r['unix_ms'] or r['received_ms']
            partial = not explicit_start and (timer > 1500 or (previous or 0) > 0)
            active_bean = db.execute('SELECT id, name FROM beans WHERE space_id=0 AND active=1 ORDER BY updated_ms DESC LIMIT 1').fetchone()
            bean_id = active_bean['id'] if active_bean else None
            bean_name = active_bean['name'] if active_bean else ''
            pending_snapshot = get_pending_dose(s, r['received_ms'])
            auto_dose = consume_pending_dose(s, r['received_ms'])
            active = db.execute(
                'INSERT INTO brews(device_id,started_ms,last_received_ms,partial,bean_id,bean,dose_g) VALUES (?,?,?,?,?,?,?)',
                (device, stamp - timer, r['received_ms'], int(partial), bean_id, bean_name, auto_dose),
            ).lastrowid
            if pending_snapshot and auto_dose is not None:
                s['auto_dose'] = dict(pending_snapshot)
            else:
                s.pop('auto_dose', None)
            s.pop('peak_w', None)
            s.pop('drop_since', None)
            if previous == 0 and s.get('sample_id') and not reset:
                db.execute('INSERT OR IGNORE INTO brew_points VALUES (?,?)', (active, s['sample_id']))
        if active:
            if s and r['uptime_ms'] - s['uptime'] > 2000:
                db.execute('UPDATE brews SET has_gap=1 WHERE id=?', (active,))
            if rising or explicit_start or explicit_stop:
                db.execute('INSERT OR IGNORE INTO brew_points VALUES (?,?)', (active, r['sample_id']))
                if explicit_stop:
                    flush_running(active)
                    db.execute("UPDATE brews SET duration_ms=?,final_cg=CASE WHEN ? >= 0 OR final_cg IS NULL THEN ? ELSE final_cg END,status='finished',last_received_ms=? WHERE id=?",
                               (timer, r['weight_cg'], r['weight_cg'], r['received_ms'], active))
                    settle_brew_liftoff(db, active)
                    mark_finished(active)
                    release_or_restore_auto_dose(s, active)
                    frozen_idle = True
                else:
                    prev_upd = pending_running.get(active)
                    w_val = r['weight_cg'] if r['weight_cg'] is not None else (prev_upd[1] if prev_upd else None)
                    pending_running[active] = (timer, w_val, r['received_ms'])
                s['advanced_at'] = r['uptime_ms']
                if r['kind'] == 'weight' and r['weight_cg'] is not None and timer >= MIN_LIFT_TIMER_MS:
                    peak = s.get('peak_w')
                    if peak is None or r['weight_cg'] > peak:
                        s['peak_w'] = r['weight_cg']
                        s.pop('drop_since', None)
                    elif peak >= MIN_POUR_PEAK_CG and r['weight_cg'] <= peak - LIFT_DROP_CG:
                        drop_since = s.get('drop_since')
                        if drop_since is None:
                            s['drop_since'] = r['uptime_ms']
                        elif r['uptime_ms'] - drop_since >= LIFT_HOLD_MS:
                            flush_running(active)
                            if settle_brew_liftoff(db, active):
                                mark_finished(active)
                                release_or_restore_auto_dose(s, active)
                                locked = True
                    else:
                        s.pop('drop_since', None)
            elif previous == timer and r['uptime_ms'] - s.get('advanced_at', r['uptime_ms']) >= 1500:
                flush_running(active)
                if settle_brew_liftoff(db, active):
                    mark_finished(active)
                elif db.execute("UPDATE brews SET status='finished' WHERE id=? AND status='running'", (active,)).rowcount:
                    mark_finished(active)
                release_or_restore_auto_dose(s, active)
                frozen_idle = True
        elif previous == timer and timer and timer > 0 and r['uptime_ms'] - s.get('uptime', r['uptime_ms']) >= 1500:
            frozen_idle = True
        s.pop('baseline', None)
        s.update(boot=r['boot_id'], timer=timer, uptime=r['uptime_ms'],
                 brew=active, locked=locked, frozen_idle=frozen_idle, sample_id=r['sample_id'])
        states[device] = s
    flush_running()
    for device, vals in latest_live.items():
        update_live(db, device, *vals)
    for device, state in states.items():
        db.execute('INSERT INTO brew_state VALUES (?,?) ON CONFLICT(device_id) DO UPDATE SET value=excluded.value',
                   (device, json.dumps(state)))
    db.execute('UPDATE notebook_cursor SET last_rowid=? WHERE id=1', (cursor,))
    return finished_ids


def _brew_ver(b: dict, comment_sig: str, review_status, review_ms: int, share_ms: int) -> str:
    raw = (
        f"{b['duration_ms']}|{b['final_cg']}|{b['status']}|{int(b['liked'])}|"
        f"{int(b['trimmed'])}|{int(b['partial'])}|{int(b['has_gap'])}|"
        f"{b.get('bean_id')}|{b.get('bean','')}|{b.get('dose_g')}|{b.get('temp_c')}|{b.get('grind_eval','')}|"
        f"{b.get('taste_feedback','')}|{b.get('notes','')}|{comment_sig}|"
        f"{review_status or ''}|{int(review_ms or 0)}|{int(share_ms or 0)}"
    )
    return hashlib.sha256(raw.encode('utf-8')).hexdigest()[:12]


def _comments_sig(comments: list[dict]) -> str:
    cnt = len(comments)
    if not cnt:
        return "0:0:0:0:0:0:0"
    mx = max(int(c['id']) for c in comments)
    rmx = max(int(c.get('ai_reply_ms') or 0) for c in comments)
    asig = sum(len(c.get('author') or '') for c in comments)
    rlen = sum(len(c.get('ai_reply') or '') for c in comments)
    gcnt = sum(1 for c in comments if c.get('has_guide'))
    tlen = sum(len(c.get('taste_tag') or '') for c in comments)
    return f"{cnt}:{mx}:{rmx}:{asig}:{rlen}:{gcnt}:{tlen}"


def public_brew(row, comment_count=0, ai_status=None, ver=None):
    b = dict(row)
    b.pop('manual_points_json', None)
    b['source'] = b.get('source') or 'scale'
    for key in ('liked', 'partial', 'has_gap', 'trimmed'):
        b[key] = bool(b.get(key, 0))
    if b['status'] == 'running' and time.time() * 1000 - b['last_received_ms'] > 30000:
        b['status'] = 'interrupted'
    b['practice'] = b['duration_ms'] < PRACTICE_MIN_DURATION_MS or (b['final_cg'] or 0) <= 0
    b['comment_count'] = int(comment_count)
    b['ai_status'] = ai_status
    if ver is not None:
        b['ver'] = ver
    return b


def list_brews(db, space_id: int = 0):
    sid = int(space_id)
    c_stats = {}
    for r in db.execute(
        "SELECT c.brew_id, count(*) AS cnt, COALESCE(MAX(c.id),0) AS mx, COALESCE(MAX(c.ai_reply_ms),0) AS rmx, "
        "COALESCE(SUM(LENGTH(c.author)),0) AS asig, COALESCE(SUM(LENGTH(c.ai_reply)),0) AS rlen, "
        "COALESCE(SUM(CASE WHEN c.guide_ext!='' THEN 1 ELSE 0 END),0) AS gcnt, "
        "COALESCE(SUM(LENGTH(c.taste_tag)),0) AS tlen "
        "FROM brew_comments c JOIN brews b ON b.id=c.brew_id WHERE b.space_id=? GROUP BY c.brew_id",
        (sid,),
    ):
        c_stats[r['brew_id']] = (
            int(r['cnt']),
            f"{r['cnt']}:{r['mx']}:{r['rmx']}:{r['asig']}:{r['rlen']}:{r['gcnt']}:{r['tlen']}",
        )
    now_ms = time.time_ns() // 1_000_000
    reviews = {}
    for r in db.execute('SELECT r.brew_id, r.status, r.updated_ms FROM brew_reviews r JOIN brews b ON b.id=r.brew_id WHERE b.space_id=?', (sid,)):
        st = r['status']
        ums = int(r['updated_ms'] or 0)
        if st == 'pending' and now_ms - ums > ai_review.STALE_PENDING_MS:
            st = 'error'
        reviews[r['brew_id']] = (st, ums)
    shares = {}
    for r in db.execute("SELECT key, updated_ms FROM kv_cache WHERE key LIKE 'share_card:%'"):
        tail = r['key'].split(':', 1)[1]
        if tail.isdigit():
            shares[int(tail)] = int(r['updated_ms'] or 0)
    out = []
    for r in db.execute('SELECT * FROM brews WHERE space_id=? ORDER BY started_ms DESC,id DESC LIMIT 100', (sid,)):
        bid = r['id']
        ccnt, csig = c_stats.get(bid, (0, '0:0:0:0:0:0:0'))
        rst, rms = reviews.get(bid, (None, 0))
        b = public_brew(r, ccnt, rst)
        b['ver'] = _brew_ver(b, csig, rst, rms, shares.get(bid, 0))
        out.append(b)
    return out


def get_guest_profile(db, client_id: str, ip_name: str, space_id: int = 0, user_id: int = 0) -> dict:
    nick = ''
    if client_id:
        row = db.execute('SELECT nickname FROM guests WHERE client_id=?', (client_id,)).fetchone()
        if row:
            nick = (row['nickname'] or '').strip()
    if not nick and user_id and int(user_id) > 0:
        urow = db.execute('SELECT nickname FROM users WHERE id=?', (int(user_id),)).fetchone()
        if urow:
            nick = (urow['nickname'] or '').strip()
    legacy_rows = db.execute(
        """SELECT c.author, count(*) AS c FROM brew_comments c JOIN brews b ON b.id=c.brew_id
           WHERE b.space_id=? AND c.client_id='' AND c.author != ''
           GROUP BY c.author ORDER BY (c.author = ?) DESC, c DESC, c.author ASC LIMIT 12""",
        (int(space_id), ip_name or ''),
    ).fetchall()
    claimable_legacy = [{'author': r['author'], 'count': int(r['c'])} for r in legacy_rows]
    claimable = next((x['count'] for x in claimable_legacy if x['author'] == ip_name), 0)
    return {
        'client_id': client_id,
        'name': nick or ip_name or '咖友',
        'custom': bool(nick),
        'ip_name': ip_name or '咖友',
        'claimable_ip_count': claimable,
        'claimable_legacy': claimable_legacy,
    }


def save_guest_profile(db, client_id: str, nickname: str, ip_name: str,
                       claim_ids=None, claim_ip_legacy: bool = False,
                       claim_legacy_authors=None) -> dict:
    if not client_id:
        raise ValueError('invalid guest id')
    if not isinstance(nickname, str):
        raise ValueError('invalid nickname')
    nick = nickname.strip()
    if len(nick) > 30:
        raise ValueError('昵称不能超过 30 个字')
    display_name = nick or ip_name or '咖友'
    now = time.time_ns() // 1_000_000
    affected_brews: set[int] = set()
    updated_comments = 0
    with db:
        db.execute(
            '''INSERT INTO guests(client_id, nickname, updated_ms) VALUES (?,?,?)
               ON CONFLICT(client_id) DO UPDATE SET nickname=excluded.nickname, updated_ms=excluded.updated_ms''',
            (client_id, nick, now),
        )
        for r in db.execute('SELECT DISTINCT brew_id FROM brew_comments WHERE client_id=?', (client_id,)):
            affected_brews.add(int(r['brew_id']))
        updated_comments += db.execute(
            'UPDATE brew_comments SET author=? WHERE client_id=?',
            (display_name, client_id),
        ).rowcount

        clean_ids = [int(x) for x in (claim_ids or []) if isinstance(x, int) and x > 0][:200]
        if clean_ids:
            q = ','.join('?' * len(clean_ids))
            for r in db.execute(
                f"SELECT DISTINCT brew_id FROM brew_comments WHERE client_id='' AND id IN ({q})",
                tuple(clean_ids),
            ):
                affected_brews.add(int(r['brew_id']))
            updated_comments += db.execute(
                f"UPDATE brew_comments SET client_id=?, author=? WHERE client_id='' AND id IN ({q})",
                (client_id, display_name, *clean_ids),
            ).rowcount

        target_authors = [
            a.strip() for a in (claim_legacy_authors or [])
            if isinstance(a, str) and 0 < len(a.strip()) <= 30
        ][:12]
        if claim_ip_legacy and ip_name and ip_name not in target_authors:
            target_authors.append(ip_name)
        for legacy_author in target_authors:
            for r in db.execute(
                "SELECT DISTINCT brew_id FROM brew_comments WHERE client_id='' AND author=?",
                (legacy_author,),
            ):
                affected_brews.add(int(r['brew_id']))
            updated_comments += db.execute(
                "UPDATE brew_comments SET client_id=?, author=? WHERE client_id='' AND author=?",
                (client_id, display_name, legacy_author),
            ).rowcount

        for bid in affected_brews:
            db.execute('DELETE FROM kv_cache WHERE key=?', (f'share_card:{bid}',))

    prof = get_guest_profile(db, client_id, ip_name)
    prof['updated_comments'] = updated_comments
    prof['affected_brews'] = sorted(affected_brews, reverse=True)
    return prof


def _format_comment_row(r, now: int, client_id: str, media_dir: Path | None, user_id: int = 0) -> dict:
    st = r['ai_reply_status'] or 'idle'
    if st == 'pending' and now - int(r['ai_reply_ms'] or r['created_ms'] or 0) > 120_000:
        st = 'error'
    gst = r['guide_status'] or 'idle'
    gerr = r['guide_error'] or ''
    if gst == 'pending' and now - int(r['ai_reply_ms'] or r['created_ms'] or 0) > 240_000:
        gst = 'error'
        gerr = gerr or '方向图绘制超时'
    img_ext = r['image_ext'] or ''
    guide_ext = r['guide_ext'] or ''
    reply_ms = int(r['ai_reply_ms'] or 0)
    ttag = r['taste_tag'] or ''
    rcid = r['client_id'] or ''
    ruid = int(r['user_id'] or 0) if 'user_id' in r.keys() else 0
    cid_int = int(r['id'])
    img_v = cache_media.DEFAULT_MEDIA_CACHE.file_version(media_dir / f"comment-{cid_int}.{img_ext}") if (media_dir and img_ext) else ''
    guide_v = cache_media.DEFAULT_MEDIA_CACHE.file_version(media_dir / f"comment-{cid_int}-guide.{guide_ext}") if (media_dir and guide_ext) else ''
    img_v = img_v or str(r['created_ms'])
    guide_v = guide_v or str(reply_ms or r['created_ms'])
    return {
        'id': r['id'], 'parent_id': r['parent_id'], 'author': r['author'], 'content': r['content'],
        'created_ms': r['created_ms'], 'ai_reply': r['ai_reply'] or '',
        'ai_reply_status': st, 'ai_reply_ms': reply_ms,
        'is_mine': bool((client_id and rcid and rcid == client_id) or (user_id and ruid and ruid == int(user_id))),
        'taste_tag': ttag, 'taste_label': decisions.TASTE_LABELS.get(ttag, ''),
        'grind_eval': (r['grind_eval'] or '') if 'grind_eval' in r.keys() else '',
        'sensory': sensory.parse_sensory(r['sensory_json']) if 'sensory_json' in r.keys() else None,
        'has_image': bool(img_ext),
        'image_url': f"./api/comments/{r['id']}/image?v={img_v}" if img_ext else None,
        'image_thumb_url': f"./api/comments/{r['id']}/image?w=240&v={img_v}" if img_ext else None,
        'has_guide': bool(guide_ext),
        'guide_url': f"./api/comments/{r['id']}/guide?v={guide_v}" if guide_ext else None,
        'guide_thumb_url': f"./api/comments/{r['id']}/guide?w=240&v={guide_v}" if guide_ext else None,
        'guide_status': gst, 'guide_caption': r['guide_caption'] or '', 'guide_error': gerr,
    }


def list_comments(db, brew_id, client_id: str = '', db_path: str | None = None, user_id: int = 0):
    now = time.time_ns() // 1_000_000
    media_dir = (Path(db_path).parent / 'comments') if db_path else None
    rows = db.execute(
        'SELECT id, parent_id, author, client_id, user_id, content, created_ms, ai_reply, ai_reply_status, ai_reply_ms, '
        'image_ext, guide_ext, guide_status, guide_caption, guide_error, taste_tag, grind_eval, sensory_json '
        'FROM brew_comments WHERE brew_id=? ORDER BY id ASC',
        (brew_id,),
    )
    return [_format_comment_row(r, now, client_id, media_dir, user_id=user_id) for r in rows]


def add_comment(db, brew_id, payload, db_path=None, client_id: str = '', space_id: int = 0, user_id: int = 0):
    if not isinstance(payload, dict):
        raise ValueError('invalid comment')
    if not db.execute('SELECT 1 FROM brews WHERE id=? AND space_id=?', (brew_id, int(space_id))).fetchone():
        raise LookupError('brew not found')
    author = payload.get('author', '')
    content = payload.get('content', '')
    if not isinstance(author, str) or not isinstance(content, str):
        raise ValueError('invalid comment fields')
    author = author.strip()
    content = content.strip()
    img_data = payload.get('image_data')
    raw_img, ext = (beans.decode_image_data(img_data) if img_data else (None, ''))
    if raw_img:
        raw_img, ext = beans.optimize_image_bytes(
            raw_img, ext, target_ext=('jpg' if ext == 'jpg' else 'webp'), max_side=1200, quality=80,
        )
    clean_sens = sensory.clean_sensory(payload.get('sensory'))
    sens_json = sensory.serialize_sensory(clean_sens)
    if len(author) > 30 or len(content) > 500 or (not content and not raw_img and not clean_sens):
        raise ValueError('请点选风味评分、写品鉴感受或上传粉层照片')
    parent_id = payload.get('parent_id')
    if parent_id is not None:
        if type(parent_id) is not int or parent_id <= 0:
            raise ValueError('invalid parent_id')
        prow = db.execute('SELECT id, parent_id FROM brew_comments WHERE id=? AND brew_id=?', (parent_id, brew_id)).fetchone()
        if not prow:
            raise LookupError('parent comment not found')
        parent_id = prow['parent_id'] or prow['id']
    now = time.time_ns() // 1000000
    cid = (client_id or '').strip()
    with db:
        cur = db.execute(
            'INSERT INTO brew_comments(brew_id, parent_id, author, client_id, user_id, content, created_ms, image_ext, sensory_json) VALUES (?,?,?,?,?,?,?,?,?)',
            (brew_id, parent_id, author, cid, int(user_id or 0), content, now, ext, sens_json),
        )
        comment_id = cur.lastrowid
    if raw_img and db_path:
        from server import comment_coach
        comment_coach.save_comment_media(db_path, comment_id, raw_img, ext)
    return {'id': comment_id, 'brew_id': brew_id, 'parent_id': parent_id, 'author': author, 'content': content, 'created_ms': now, 'has_image': bool(raw_img), 'sensory': clean_sens}


def delete_comment(db, brew_id, comment_id, db_path=None, *, space_id: int = 0, client_id: str = '', is_owner: bool = True, user_id: int = 0):
    if not db.execute('SELECT 1 FROM brews WHERE id=? AND space_id=?', (brew_id, int(space_id))).fetchone():
        raise LookupError('brew not found')
    row = db.execute('SELECT id, parent_id, client_id, user_id FROM brew_comments WHERE id=? AND brew_id=?', (comment_id, brew_id)).fetchone()
    if not row:
        raise LookupError('comment not found')
    if int(space_id) == 0:
        if not is_owner:
            raise spaces.SpaceForbiddenError('仅吧主可以删除留言')
    else:
        ruid = int(row['user_id'] or 0) if 'user_id' in row.keys() else 0
        is_author = bool((client_id and row['client_id'] == client_id) or (user_id and ruid and ruid == int(user_id)))
        if not is_owner and not is_author:
            raise spaces.SpaceForbiddenError('仅吧主或留言本人可以删除')
    ids = [int(row['id'])]
    if row['parent_id'] is None:
        children = db.execute('SELECT id FROM brew_comments WHERE brew_id=? AND parent_id=?', (brew_id, comment_id)).fetchall()
        ids.extend(int(r['id']) for r in children)
    q = ','.join('?' * len(ids))
    with db:
        deleted = db.execute(f'DELETE FROM brew_comments WHERE brew_id=? AND id IN ({q})', (brew_id, *ids)).rowcount
    if db_path:
        from server import comment_coach
        mdir = comment_coach.comment_media_dir(db_path)
        for cid in ids:
            for suffix in ('', '-guide'):
                for ext in ('jpg', 'png', 'webp'):
                    p = mdir / f'comment-{cid}{suffix}.{ext}'
                    p.unlink(missing_ok=True)
                    cache_media.DEFAULT_MEDIA_CACHE.invalidate_file(p)
    return deleted


def _load_brew_points(db, brew_id: int, b: dict, compact: bool, points_cache=None, manual_json: str = ''):
    if manual_json:
        try:
            raw = json.loads(manual_json)
            if isinstance(raw, list) and raw:
                return raw if compact else [{'t': p[0], 'w': p[1], 'f': p[2], 'u': p[0], 'gap': False} for p in raw]
        except ValueError:
            pass
    ckey = (int(brew_id), int(b['duration_ms']), b['final_cg'], int(b['trimmed']))
    if compact and points_cache is not None and b['status'] != 'running':
        hit = points_cache.get(ckey)
        if hit is not None:
            return hit
    cur = db.cursor()
    cur.row_factory = None
    pts = cur.execute(
        'SELECT s.timer_ms, s.weight_cg, s.flow_cgps, s.uptime_ms '
        'FROM brew_points p JOIN samples s ON s.rowid=p.sample_id '
        'WHERE p.brew_id=? ORDER BY s.timer_ms, p.sample_id',
        (brew_id,),
    ).fetchall()
    n = len(pts)
    last_i = n - 1
    peak_idx = -1
    if compact:
        peak_w = -10**9
        for i, pt in enumerate(pts):
            if pt[1] is not None and pt[1] > peak_w:
                peak_w = pt[1]
                peak_idx = i
    stride = max(1, math.ceil(n / (360 if compact else 1800)))
    out = []
    gap = False
    prev_u = 0
    for i, pt in enumerate(pts):
        u = pt[3]
        if i > 0 and u - prev_u > 2000:
            gap = True
        prev_u = u
        if i % stride == 0 or i == last_i or (compact and i == peak_idx):
            if compact:
                out.append([pt[0], pt[1], pt[2], 1] if gap else [pt[0], pt[1], pt[2]])
            else:
                out.append({'t': pt[0], 'w': pt[1], 'f': pt[2], 'u': u, 'gap': bool(gap)})
            gap = False
    if compact and points_cache is not None and b['status'] != 'running':
        points_cache.put(ckey, out, len(out) * 48 + 64)
    return out


def brew_detail(db, brew_id, compact=False, client_id: str = '', *,
                no_bean_card: bool = False, db_path: str | None = None,
                bean_map: dict | None = None, brew_row=None, points_cache=None,
                share_card=_UNSET, space_id: int = 0, user_id: int = 0):
    row = brew_row if brew_row is not None else db.execute('SELECT * FROM brews WHERE id=? AND space_id=?', (brew_id, int(space_id))).fetchone()
    if not row or int(row['space_id'] if 'space_id' in row.keys() else 0) != int(space_id):
        raise LookupError('brew not found')
    comments = list_comments(db, brew_id, client_id=client_id, db_path=db_path, user_id=user_id)
    review = ai_review.read_review(db, brew_id)
    sc = ai_review.read_kv(db, f'share_card:{brew_id}') if share_card is _UNSET else share_card
    mjson = row['manual_points_json'] if 'manual_points_json' in row.keys() else ''
    b = public_brew(row, len(comments), review['status'] if review else None)
    b['ver'] = _brew_ver(
        b, _comments_sig(comments),
        review['status'] if review else None,
        int(review['updated_ms']) if review else 0,
        int(sc['updated_ms']) if isinstance(sc, dict) and sc.get('updated_ms') else 0,
    )
    pts = _load_brew_points(db, brew_id, b, compact, points_cache=points_cache, manual_json=mjson or '')
    if compact:
        b['points_packed'] = pts
    else:
        b['points'] = pts
    b['comments'] = comments
    b['sensory_summary'] = sensory.aggregate_comments(comments)
    b['ai_review'] = review
    if not no_bean_card:
        bid = b.get('bean_id')
        if bid:
            if bean_map is not None:
                b['bean_card'] = bean_map.get(bid)
            else:
                try:
                    b['bean_card'] = beans.get_bean(db, bid, db_path=db_path, space_id=space_id)
                except LookupError:
                    b['bean_card'] = None
        else:
            b['bean_card'] = None
    return b


def batch_brew_details(db, brew_ids: list[int], *, compact: bool = True, client_id: str = '',
                       no_bean_card: bool = True, db_path: str | None = None,
                       points_cache=None, ai_enabled: bool = False, space_id: int = 0, user_id: int = 0) -> dict[str, dict]:
    clean: list[int] = []
    seen: set[int] = set()
    for raw_id in brew_ids:
        if isinstance(raw_id, int) and raw_id > 0 and raw_id not in seen:
            seen.add(raw_id)
            clean.append(raw_id)
            if len(clean) >= 10:
                break
    if not clean:
        return {}
    q = ','.join('?' * len(clean))
    rows = {r['id']: r for r in db.execute(f'SELECT * FROM brews WHERE space_id=? AND id IN ({q})', (int(space_id), *clean))}
    if not rows:
        return {}
    now = time.time_ns() // 1_000_000
    media_dir = (Path(db_path).parent / 'comments') if db_path else None
    comments_by: dict[int, list[dict]] = {bid: [] for bid in rows}
    rq = ','.join('?' * len(rows))
    for cr in db.execute(
        f'SELECT brew_id, id, parent_id, author, client_id, user_id, content, created_ms, ai_reply, ai_reply_status, ai_reply_ms, '
        f'image_ext, guide_ext, guide_status, guide_caption, guide_error, taste_tag, grind_eval, sensory_json '
        f'FROM brew_comments WHERE brew_id IN ({rq}) ORDER BY id ASC',
        tuple(rows.keys()),
    ):
        comments_by[cr['brew_id']].append(_format_comment_row(cr, now, client_id, media_dir, user_id=user_id))
    reviews_by: dict[int, dict] = {}
    for bid in rows:
        rv = ai_review.read_review(db, bid)
        if rv:
            reviews_by[bid] = rv
    sc_keys = [f'share_card:{bid}' for bid in rows]
    sq = ','.join('?' * len(sc_keys))
    shares_by: dict[int, dict] = {}
    for sr in db.execute(f'SELECT key, value, updated_ms FROM kv_cache WHERE key IN ({sq})', tuple(sc_keys)):
        try:
            shares_by[int(sr['key'].split(':', 1)[1])] = json.loads(sr['value']) | {'updated_ms': int(sr['updated_ms'])}
        except ValueError:
            pass
    bean_map = None if no_bean_card else {b['id']: b for b in beans.list_beans(db, db_path=db_path, space_id=space_id)}
    items: dict[str, dict] = {}
    for bid in clean:
        row = rows.get(bid)
        if not row:
            continue
        comments = comments_by[bid]
        review = reviews_by.get(bid)
        sc = shares_by.get(bid)
        mjson = row['manual_points_json'] if 'manual_points_json' in row.keys() else ''
        b = public_brew(row, len(comments), review['status'] if review else None)
        b['ver'] = _brew_ver(
            b, _comments_sig(comments),
            review['status'] if review else None,
            int(review['updated_ms']) if review else 0,
            int(sc['updated_ms']) if isinstance(sc, dict) and sc.get('updated_ms') else 0,
        )
        pts = _load_brew_points(db, bid, b, compact, points_cache=points_cache, manual_json=mjson or '')
        if compact:
            b['points_packed'] = pts
        else:
            b['points'] = pts
        b['comments'] = comments
        b['sensory_summary'] = sensory.aggregate_comments(comments)
        b['ai_review'] = review
        b['ai_enabled'] = ai_enabled
        b['share_card'] = sc
        if not no_bean_card:
            b['bean_card'] = bean_map.get(b.get('bean_id')) if (bean_map and b.get('bean_id')) else None
        items[str(bid)] = b
    return items


def annotate(db, brew_id, patch, *, space_id: int = 0, is_owner: bool = True):
    if not isinstance(patch, dict) or not patch or set(patch) - {'liked','notes','bean','dose_g','temp_c','bean_id','taste_feedback','grind_eval'}:
        raise ValueError('invalid annotation fields')
    if not spaces.can_operate(space_id, is_owner) and (set(patch) - {'liked', 'taste_feedback'}):
        raise spaces.SpaceForbiddenError('仅吧主可以编辑冲煮参数与备注')
    patch = dict(patch)
    for key, value in list(patch.items()):
        if key == 'liked' and type(value) is not bool:
            raise ValueError('liked must be boolean')
        if key in ('notes', 'bean', 'grind_eval') and (not isinstance(value, str) or len(value) > (2000 if key == 'notes' else (40 if key == 'grind_eval' else 100))):
            raise ValueError('text too long')
        if key == 'grind_eval':
            patch['grind_eval'] = value.strip()
            patch['grind_source'] = 'manual' if patch['grind_eval'] else ''
        if key == 'taste_feedback':
            if value is None:
                patch['taste_feedback'] = ''
            elif not isinstance(value, str) or value not in TASTE_FEEDBACK_LABELS:
                raise ValueError('invalid taste_feedback')
        if key == 'dose_g' and value is not None and (type(value) not in (int,float) or not math.isfinite(value) or not 0 < value <= 200):
            raise ValueError('dose must be 0..200g')
        if key == 'temp_c' and value is not None and (type(value) not in (int,float) or not math.isfinite(value) or not 50 <= value <= 100):
            raise ValueError('temp_c must be 50..100')
        if key == 'bean_id':
            if value is not None:
                if type(value) is not int or value <= 0:
                    raise ValueError('invalid bean_id')
                brow = db.execute('SELECT name FROM beans WHERE id=? AND space_id=?', (value, int(space_id))).fetchone()
                if not brow:
                    raise LookupError('bean not found')
                if not patch.get('bean'):
                    patch['bean'] = brow['name']
    with db:
        changed = db.execute('UPDATE brews SET ' + ','.join(f'{k}=?' for k in patch) + ' WHERE id=? AND space_id=?',
                             (*patch.values(), brew_id, int(space_id))).rowcount
        if not changed:
            raise LookupError('brew not found')


def overview(db, *, db_path: str | None = None, bean_list=None, space_id: int = 0):
    sid = int(space_id)
    last = None
    if sid == 0:
        last = db.execute('SELECT timer_ms,weight_cg,flow_cgps,battery_pct,received_ms FROM device_live ORDER BY received_ms DESC LIMIT 1').fetchone()
        if not last:
            last = db.execute('SELECT timer_ms,weight_cg,flow_cgps,battery_pct,received_ms FROM samples WHERE kind="weight" ORDER BY rowid DESC LIMIT 1').fetchone()
    agg = db.execute('''
        SELECT count(*) AS all_total,
               COALESCE(SUM(CASE WHEN duration_ms >= 15000 AND COALESCE(final_cg, 0) > 0 THEN 1 ELSE 0 END), 0) AS real_total,
               COALESCE(SUM(liked), 0) AS liked,
               MAX(last_received_ms) AS max_brew_ms,
               MAX(id) AS max_brew_id,
               MAX(CASE WHEN status='running' THEN id ELSE 0 END) AS running_id,
               COALESCE(SUM(LENGTH(bean) + LENGTH(notes) + LENGTH(grind_eval) + COALESCE(bean_id, 0) +
                   CASE taste_feedback WHEN 'sour_weak' THEN 1 WHEN 'balanced' THEN 2 WHEN 'bitter_astringent' THEN 3 ELSE 0 END), 0) AS meta_sig,
               COALESCE(SUM(CASE WHEN source='scale' THEN 1 ELSE 0 END), 0) AS scale_cnt,
               COALESCE(ROUND(SUM(COALESCE(dose_g, 0) + COALESCE(temp_c, 0)), 1), 0) AS param_sig
        FROM brews WHERE space_id=?
    ''', (sid,)).fetchone()
    c_agg = db.execute("SELECT count(*) AS c, COALESCE(MAX(c.id), 0) AS mx, COALESCE(MAX(c.ai_reply_ms), 0) AS rmx, COALESCE(SUM(LENGTH(c.author) + LENGTH(c.sensory_json)), 0) AS asig, COALESCE(SUM(CASE WHEN c.sensory_json != '' THEN LENGTH(c.sensory_json) + LENGTH(c.author) + 1 ELSE 0 END), 0) AS ssig, COALESCE(SUM(CASE WHEN c.ai_reply_status='pending' OR c.guide_status='pending' THEN 1 ELSE 0 END), 0) AS pend FROM brew_comments c JOIN brews b ON b.id=c.brew_id WHERE b.space_id=?", (sid,)).fetchone()
    r_agg = db.execute("SELECT COALESCE(MAX(r.updated_ms), 0) AS mx, COALESCE(SUM(CASE WHEN r.status='pending' THEN 1 ELSE 0 END), 0) AS pend FROM brew_reviews r JOIN brews b ON b.id=r.brew_id WHERE b.space_id=?", (sid,)).fetchone()
    b_agg = db.execute("SELECT count(*) AS c, COALESCE(MAX(updated_ms), 0) AS mx, COALESCE(SUM(CASE WHEN ai_status='pending' OR art_status='pending' THEN 1 ELSE 0 END), 0) AS pend FROM beans WHERE space_id=?", (sid,)).fetchone()
    l_agg = db.execute("SELECT count(*) AS c, COALESCE(MAX(updated_ms), 0) AS mx, COALESCE(SUM(liked), 0) AS lk, COALESCE(SUM(CASE WHEN ai_status='pending' THEN 1 ELSE 0 END), 0) AS pend FROM latte_arts WHERE space_id=?", (sid,)).fetchone()
    adv_key = 'bean_advisor' if sid == 0 else f'bean_advisor:{sid}'
    adv_row = db.execute("SELECT updated_ms FROM kv_cache WHERE key=?", (adv_key,)).fetchone()
    adv_ms = int(adv_row['updated_ms']) if adv_row else 0
    sc_row = db.execute("SELECT COALESCE(MAX(k.updated_ms), 0) AS mx FROM kv_cache k JOIN brews b ON k.key=('share_card:' || b.id) WHERE b.space_id=?", (sid,)).fetchone()
    sc_ms = int(sc_row['mx']) if sc_row else 0
    if bean_list is None:
        bean_list = beans.list_beans(db, db_path=db_path, space_id=sid)
    active_bean = next((b for b in bean_list if b['active']), None)
    stock = [(b['id'], b['brew_count'], b['used_g']) for b in bean_list]
    stock_ver = hashlib.sha256(str(stock).encode()).hexdigest()[:16]
    brews_ver = f"{agg['all_total']}:{agg['max_brew_id'] or 0}:{agg['max_brew_ms'] or 0}:{agg['liked']}:{agg['meta_sig']}:{agg['param_sig']}:{c_agg['c']}:{c_agg['mx']}:{c_agg['rmx']}:{c_agg['asig']}:{r_agg['mx']}:{sc_ms}"
    beans_ver = f"{b_agg['c']}:{b_agg['mx']}:{active_bean['id'] if active_bean else 0}:{stock_ver}:{adv_ms}:{c_agg['ssig']}"
    latte_ver = f"{l_agg['c']}:{l_agg['mx']}:{l_agg['lk']}:{l_agg['pend']}"
    now_ms = int(time.time() * 1000)
    pending_dose = None
    if sid == 0:
        for sr in db.execute('SELECT value FROM brew_state').fetchall():
            try:
                pd = get_pending_dose(json.loads(sr['value']), now_ms)
                if pd and (pending_dose is None or int(pd.get('at_ms') or 0) > int(pending_dose.get('at_ms') or 0)):
                    pending_dose = pd
            except ValueError:
                pass
    return {
        'latest': dict(last) if last else None,
        'has_hardware_scale': bool(sid == 0 and (last is not None or (agg['scale_cnt'] or 0) > 0)),
        'stats': {'total': agg['real_total'], 'all_total': agg['all_total'], 'liked': agg['liked'], 'beans': b_agg['c'], 'latte': l_agg['c']},
        'active_bean': active_bean,
        'pending_dose': pending_dose,
        'versions': {'brews': brews_ver, 'beans': beans_ver, 'latte': latte_ver},
        'running_brew_id': agg['running_id'] or None,
        'pending_ai': bool((r_agg['pend'] or 0) > 0 or (b_agg['pend'] or 0) > 0 or (c_agg['pend'] or 0) > 0 or (l_agg['pend'] or 0) > 0),
        'now_ms': now_ms,
    }


def bootstrap(db, brew_id=None, client_id: str = '', *, db_path: str | None = None, points_cache=None, space_id: int = 0):
    b_list = list_brews(db, space_id=space_id)
    bean_list = beans.list_beans(db, db_path=db_path, space_id=space_id)
    st = overview(db, db_path=db_path, bean_list=bean_list, space_id=space_id)
    target = next((b for b in b_list if b['id'] == brew_id), None) if brew_id else None
    first = target or next((b for b in b_list if not b['practice']), b_list[0] if b_list else None)
    bean_map = {b['id']: b for b in bean_list}
    detail = brew_detail(
        db, first['id'], compact=True, client_id=client_id,
        db_path=db_path, bean_map=bean_map, points_cache=points_cache, space_id=space_id,
    ) if first else None
    return {'status': st, 'brews': b_list, 'beans': bean_list, 'detail': detail}
