"""Behavioural tests of 014_tracker.sql on a real PostgreSQL (own database)."""
import uuid
from datetime import datetime, timedelta, timezone

import pytest
from psycopg.types.json import Jsonb

from conftest import Session, make_db
from test_migrations_live import add_user

pytestmark = pytest.mark.pglive

DB = "fa_tracker"
O1, O2, ADMIN, O3 = (str(uuid.uuid4()) for _ in range(4))
CH = "A" * 43
CH2 = "B" * 43
FAR = "now() + interval '1 day'"


def set_cutoff(conn, expr):
    conn.execute("create or replace function public._tracker_cutoff() returns timestamptz"
                 f" language sql stable set search_path = '' as $$ select {expr} $$")


@pytest.fixture(scope="module")
def conn():
    c = make_db(DB)
    add_user(c, O1, "trk_one")
    add_user(c, O2, "trk_two")
    add_user(c, O3, "trk_three")
    add_user(c, ADMIN, "trk_admin", role="admin")
    for o in (O1, O2):
        c.execute("insert into public.attendance (officer_id, work_date, beat, distributor_name,"
                  " work_started_at) values (%s, public.ist_today(), 'b', 'd', now() - interval '3 hours')", (o,))
    set_cutoff(c, FAR)
    yield c
    c.close()


@pytest.fixture(scope="module")
def sess(conn):
    opened = []

    def make(role, uid=None):
        s = Session(DB, role, uid)
        opened.append(s)
        return s

    yield make
    for s in opened:
        s.close()


def dev():
    return str(uuid.uuid4())


def pair(s, d, ch=CH):
    s.conn.execute("select public.pair_device(%s::uuid, %s)", (d, ch))


def claim(s, d, ch, th):
    return s.one("select public.claim_tracker(%s::uuid, %s, %s)", (d, ch, th))


def linked(sess, uid=O1):
    """Pair as officer, claim as anon; return (device, token_hash)."""
    d, th = dev(), uuid.uuid4().hex
    pair(sess("authenticated", uid), d)
    assert claim(sess("anon"), d, CH, th) is True
    return d, th


def pt(minutes_ago, lat=12.97, lng=77.59, acc=15, secs=0):
    t = datetime.now(timezone.utc) - timedelta(minutes=minutes_ago, seconds=secs)
    return {"lat": lat, "lng": lng, "accuracy": acc, "recorded_at": t.isoformat()}


def add(s, th, pts):
    return s.one("select public.tracker_add_pings(%s, %s)", (th, Jsonb(pts)))


def test_claim_false_before_pair_wrong_challenge_and_expiry(conn, sess):
    anon = sess("anon")
    d = dev()
    assert claim(anon, d, CH, "h" * 8) is False  # before pair
    pair(sess("authenticated", O1), d)
    assert claim(anon, d, CH2, "h" * 8) is False  # wrong challenge
    assert claim(anon, d, None, "h" * 8) is False
    assert claim(anon, d, CH, None) is False
    conn.execute("update public.tracker_devices set challenge_expires_at = now() - interval '1 second'"
                 " where device_id = %s", (d,))
    assert claim(anon, d, CH, "h" * 8) is False  # expired
    assert conn.execute("select token_hash from public.tracker_devices where device_id = %s",
                        (d,)).fetchone()[0] is None


def test_claim_true_once_then_false(conn, sess):
    anon = sess("anon")
    d = dev()
    pair(sess("authenticated", O1), d)
    assert claim(anon, d, CH, "once-hash") is True
    assert claim(anon, d, CH, "other-hash") is False
    row = conn.execute("select token_hash, challenge, paired_at is not null from public.tracker_devices"
                       " where device_id = %s", (d,)).fetchone()
    assert row == ("once-hash", None, True)


def test_pair_validation(sess):
    o = sess("authenticated", O1)
    assert o.err("select public.pair_device(%s::uuid, 'short')", (dev(),)).diag.message_primary == "bad_input"
    assert o.err("select public.pair_device(%s::uuid, %s)", (dev(), "!" * 43)).diag.message_primary == "bad_input"


def test_authenticated_non_officer_cannot_pair(sess):
    for uid in (ADMIN, str(uuid.uuid4())):
        e = sess("authenticated", uid).err("select public.pair_device(%s::uuid, %s)", (dev(), CH))
        assert e.diag.message_primary == "not_officer"
    assert sess("anon").err("select public.pair_device(%s::uuid, %s)", (dev(), CH)).sqlstate == "42501"


def test_inactive_officer_cannot_pair(conn, sess):
    conn.execute("update public.profiles set active = false where id = %s", (O3,))
    e = sess("authenticated", O3).err("select public.pair_device(%s::uuid, %s)", (dev(), CH))
    assert e.diag.message_primary == "not_officer"
    conn.execute("update public.profiles set active = true where id = %s", (O3,))


def test_status_good_unknown_revoked_inactive(conn, sess):
    anon = sess("anon")
    d, th = linked(sess, O1)
    s = anon.one("select public.tracker_status(%s)", (th,))
    assert s["track"] is True and s["name"] == "Trk_One"
    assert s["until"].endswith("T21:00:00+05:30")
    assert conn.execute("select last_seen_at is not null from public.tracker_devices where device_id = %s",
                        (d,)).fetchone()[0]
    assert anon.one("select public.tracker_status('nope')") is None
    assert anon.one("select public.tracker_status(null)") is None
    conn.execute("update public.tracker_devices set revoked_at = now() where device_id = %s", (d,))
    assert anon.one("select public.tracker_status(%s)", (th,)) is None
    d2, th2 = linked(sess, O3)
    conn.execute("update public.profiles set active = false where id = %s", (O3,))
    assert anon.one("select public.tracker_status(%s)", (th2,)) is None
    assert anon.err("select public.tracker_add_pings(%s, '[]')", (th2,)).diag.message_primary == "bad_token"
    conn.execute("update public.profiles set active = true where id = %s", (O3,))


def test_status_track_false_without_started_work(sess):
    d, th = linked(sess, O3)  # O3 has no attendance
    assert sess("anon").one("select public.tracker_status(%s)", (th,))["track"] is False


def test_add_pings_bad_token_and_input(sess):
    anon = sess("anon")
    assert anon.err("select public.tracker_add_pings('nope', '[]')").diag.message_primary == "bad_token"
    d, th = linked(sess, O2)
    assert anon.err("select public.tracker_add_pings(%s, '{}')", (th,)).diag.message_primary == "bad_input"


def test_add_pings_accepts_and_stores_device(conn, sess):
    anon = sess("anon")
    d, th = linked(sess, O2)
    r = add(anon, th, [pt(30), pt(20), pt(10, acc=150 + 100)])  # last: accuracy too poor
    assert r == {"accepted": 2, "track": True}
    rows = conn.execute("select source, device_id::text, accuracy_m from public.location_pings"
                        " where officer_id = %s and device_id is not null", (O2,)).fetchall()
    assert len(rows) == 2 and all(r[:2] == ("app", d) for r in rows)
    # too close (< 25 s) to an accepted point
    assert add(anon, th, [pt(20, secs=-10)])["accepted"] == 0


def test_spacing_is_per_source(conn, sess):
    anon = sess("anon")
    d, th = linked(sess, O1)
    base = datetime.now(timezone.utc) - timedelta(minutes=50)
    web = sess("authenticated", O1)
    assert web.one("select public.add_pings(%s)", (Jsonb([{"lat": 12.97, "lng": 77.59, "acc": 10,
                                                           "t": base.isoformat()}]),))["accepted"] == 1
    # app ping 5 s from the web ping is fine
    r = add(anon, th, [{"lat": 12.97, "lng": 77.59, "accuracy": 10,
                        "recorded_at": (base + timedelta(seconds=5)).isoformat()}])
    assert r["accepted"] == 1
    # a second app ping 10 s from the app ping is rejected; a second web one 10 s from web too
    r = add(anon, th, [{"lat": 12.97, "lng": 77.59, "accuracy": 10,
                        "recorded_at": (base + timedelta(seconds=15)).isoformat()}])
    assert r["accepted"] == 0
    assert web.one("select public.add_pings(%s)", (Jsonb([{"lat": 12.97, "lng": 77.59, "acc": 10,
                  "t": (base + timedelta(seconds=10)).isoformat()}]),))["accepted"] == 0


def test_cutoff_at_21_ist(conn, sess):
    anon = sess("anon")
    d, th = linked(sess, O2)
    set_cutoff(conn, "now() - interval '1 minute'")
    try:
        assert anon.one("select public.tracker_status(%s)", (th,))["track"] is False
        assert add(anon, th, [pt(5)]) == {"accepted": 0, "track": False}
    finally:
        set_cutoff(conn, FAR)
    assert add(anon, th, [pt(5)]) == {"accepted": 1, "track": True}


def test_real_cutoff_expression_is_21_ist(conn):
    c = connect_fresh_cutoff()
    try:
        row = c.execute("select public._tracker_cutoff() at time zone 'Asia/Kolkata',"
                        " public.ist_today()").fetchone()
        assert row[0] == datetime.combine(row[1], datetime.min.time()) + timedelta(hours=21)
    finally:
        c.close()


def connect_fresh_cutoff():
    """A separate database holding the unmodified migration function."""
    return make_db("fa_tracker_cutoff")


def test_no_pings_after_work_ended(conn, sess):
    anon = sess("anon")
    d, th = linked(sess, O2)
    conn.execute("update public.attendance set work_ended_at = now() - interval '1 minute'"
                 " where officer_id = %s and work_date = public.ist_today()", (O2,))
    try:
        r = add(anon, th, [pt(0, secs=-1) | {"lat": 13.5}])
        assert r == {"accepted": 0, "track": False}
        assert anon.one("select public.tracker_status(%s)", (th,))["track"] is False
    finally:
        conn.execute("update public.attendance set work_ended_at = null where officer_id = %s", (O2,))


def test_repair_to_other_officer_kills_old_token(conn, sess):
    anon = sess("anon")
    d, th = linked(sess, O1)
    assert anon.one("select public.tracker_status(%s)", (th,)) is not None
    pair(sess("authenticated", O2), d, CH2)
    assert anon.one("select public.tracker_status(%s)", (th,)) is None
    assert anon.err("select public.tracker_add_pings(%s, '[]')", (th,)).diag.message_primary == "bad_token"
    assert conn.execute("select officer_id::text, token_hash, revoked_at from public.tracker_devices"
                        " where device_id = %s", (d,)).fetchone() == (O2, None, None)
    th2 = uuid.uuid4().hex
    assert claim(anon, d, CH2, th2) is True
    assert anon.one("select public.tracker_status(%s)", (th2,))["name"] == "Trk_Two"


def test_anon_cannot_read_tracker_devices(sess):
    for role, uid in (("anon", None), ("authenticated", O1), ("authenticated", ADMIN)):
        s = sess(role, uid)
        assert s.err("select * from public.tracker_devices").sqlstate == "42501"
    for fn in ("_tracker_cutoff()", "_tracker_track(null)"):
        assert sess("anon").err(f"select public.{fn}").sqlstate == "42501"


def test_anon_cannot_use_other_rpcs(sess):
    assert sess("anon").err("select public.add_pings('[]')").sqlstate == "42501"


def mismatch(conn, officer):
    return conn.execute("select location_mismatch from public.employee_today_v where id = %s",
                        (officer,)).fetchone()[0]


def test_location_mismatch(conn, sess):
    o = str(uuid.uuid4())
    add_user(conn, o, "trk_mm")
    conn.execute("insert into public.attendance (officer_id, work_date, beat, distributor_name,"
                 " work_started_at) values (%s, public.ist_today(), 'b', 'd', now() - interval '3 hours')", (o,))

    def ins(source, lat, lng, secs_ago):
        conn.execute("insert into public.location_pings (officer_id, lat, lng, recorded_at, source)"
                     " values (%s, %s, %s, now() - %s * interval '1 second', %s)", (o, lat, lng, secs_ago, source))

    assert mismatch(conn, o) is False  # no pings
    ins("web", 12.9700, 77.5900, 100)
    assert mismatch(conn, o) is False  # web only
    ins("app", 12.9700, 77.5901, 90)
    assert mismatch(conn, o) is False  # ~11 m apart
    ins("app", 12.9800, 77.5900, 60)  # ~1.1 km from web, 40 s apart
    assert mismatch(conn, o) is True
    conn.execute("delete from public.location_pings where officer_id = %s", (o,))
    ins("web", 12.9700, 77.5900, 400)
    ins("app", 12.9800, 77.5900, 100)  # far apart in space and 300 s apart in time
    assert mismatch(conn, o) is False
    conn.execute("delete from public.location_pings where officer_id = %s", (o,))
    ins("web", 12.9700, 77.5900, 900)
    ins("app", 12.9800, 77.5900, 880)  # mismatch but older than 10 minutes
    assert mismatch(conn, o) is False
    # the admin and the officer read the new column through the view
    assert sess("authenticated", ADMIN).one(
        "select location_mismatch from public.employee_today_v where id = %s", (o,)) is False
