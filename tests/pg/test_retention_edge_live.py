"""Edge-case behavioural tests of 012_retention.sql on a real PostgreSQL 17 (see scripts/pgtest).

Complements test_retention_live.py. Runs in its own database (fa_retention_edge) because the purge is
global. Boundary rows are inserted as superuser inside one transaction so now() is the same instant for
the inserts and the purge.
"""
import re
import threading
import time
import uuid

import psycopg
import pytest
from psycopg.types.json import Jsonb

from conftest import MIGRATIONS, Session, apply_sql, connect, make_db
from test_migrations_live import add_user

pytestmark = pytest.mark.pglive

DB = "fa_retention_edge"
O, ADMIN = str(uuid.uuid4()), str(uuid.uuid4())
M012 = next(m for m in MIGRATIONS if m.name == "012_retention.sql")
ACL = ("select p.proacl::text, p.prosecdef, p.proconfig::text from pg_catalog.pg_proc p"
       " where p.oid = 'public.purge_old_pings()'::regprocedure")


@pytest.fixture(scope="module")
def edb():
    conn = make_db(DB)
    add_user(conn, O, "ret_edge_o")
    add_user(conn, ADMIN, "ret_edge_boss", role="admin")
    yield conn
    conn.close()
    with connect() as c:
        c.execute(f"drop database if exists {DB} with (force)")


@pytest.fixture(autouse=True)
def clean(edb):
    edb.execute("delete from public.location_pings")
    yield


def officer(conn, name):
    uid = str(uuid.uuid4())
    add_user(conn, uid, f"{name}_{uid[:6]}")
    return uid


def count(conn, where="true"):
    return conn.execute(f"select count(*) from public.location_pings where {where}").fetchone()[0]


def purge(conn):
    return conn.execute("select public.purge_old_pings()").fetchone()[0]


def table_counts(conn):
    rows = conn.execute("select c.oid::regclass::text from pg_class c join pg_namespace n on n.oid = c.relnamespace"
                        " where n.nspname in ('public', 'auth', 'storage') and c.relkind = 'r'"
                        " and c.relname <> 'location_pings' order by 1").fetchall()
    return {t: conn.execute(f"select count(*) from {t}").fetchone()[0] for (t,) in rows}


# ---- 30-day boundary -----------------------------------------------------------------------------

def test_boundary_just_before_at_and_just_after_30_days(edb):
    with edb.transaction():
        for label, off in (("older", "30 days 1 microsecond"), ("at", "30 days"),
                           ("newer", "30 days -1 microsecond")):
            edb.execute("insert into public.location_pings (officer_id, lat, lng, recorded_at, source)"
                        " values (%s, 12.9, 77.5, now() - %s::interval, 'web')", (O, off))
        assert purge(edb) == 1
        # strict '<': the row exactly 30 days old and the one a microsecond younger stay
        assert count(edb, "recorded_at = now() - interval '30 days'") == 1
        assert count(edb, "recorded_at = now() - interval '30 days' + interval '1 microsecond'") == 1
        assert count(edb, "recorded_at < now() - interval '30 days'") == 0


def test_future_pings_are_kept(edb):
    for off in ("1 second", "1 day", "31 days", "100 years"):
        edb.execute("insert into public.location_pings (officer_id, lat, lng, recorded_at, source)"
                    " values (%s, 12.9, 77.5, now() + %s::interval, 'app')", (O, off))
    assert purge(edb) == 0
    assert count(edb) == 4


def test_empty_table_returns_zero(edb):
    assert count(edb) == 0
    assert purge(edb) == 0


def test_extreme_old_values_purged(edb):
    edb.execute("insert into public.location_pings (officer_id, lat, lng, recorded_at, source) values"
                " (%s, 1, 1, '-infinity', 'web'), (%s, 1, 1, '1970-01-01Z', 'app'), (%s, 1, 1, 'infinity', 'web')",
                (O, O, O))
    assert purge(edb) == 2
    assert count(edb, "recorded_at = 'infinity'") == 1


@pytest.mark.parametrize("tz", ["UTC", "Asia/Kolkata", "Pacific/Kiritimati"])
def test_cutoff_is_720_hours_in_non_dst_session_zones(edb, tz):
    with edb.transaction():
        edb.execute(f"set local timezone = '{tz}'")
        edb.execute("insert into public.location_pings (officer_id, lat, lng, recorded_at, source) values"
                    " (%s, 1, 1, now() - interval '720 hours' - interval '1 second', 'web'),"
                    " (%s, 1, 1, now() - interval '720 hours' + interval '1 second', 'app')", (O, O))
        assert purge(edb) == 1


def test_cutoff_independent_of_dst_session_timezone(edb):
    """Calendar '30 days' in a DST zone may differ from 720 h; skipped when no DST change is in the window."""
    tz = "America/New_York"
    with edb.transaction():
        edb.execute(f"set local timezone = '{tz}'")
        shift = edb.execute("select (now() - interval '30 days') - (now() - interval '720 hours')").fetchone()[0]
        if not shift:
            pytest.skip("no DST transition in the last 30 days for " + tz)
        edb.execute("insert into public.location_pings (officer_id, lat, lng, recorded_at, source) values"
                    " (%s, 1, 1, now() - interval '720 hours' - interval '30 minutes', 'web'),"
                    " (%s, 1, 1, now() - interval '720 hours' + interval '30 minutes', 'app')", (O, O))
        # 'older than 30 days' (AC) == older than 720 h regardless of the caller's TimeZone
        assert purge(edb) == 1, f"cutoff shifted by {shift} under TimeZone={tz}"


# ---- other tables untouched ----------------------------------------------------------------------

def test_no_fk_or_trigger_hangs_off_location_pings(edb):
    assert edb.execute("select count(*) from pg_constraint where confrelid = 'public.location_pings'::regclass"
                       ).fetchone()[0] == 0
    assert edb.execute("select count(*) from pg_trigger where tgrelid = 'public.location_pings'::regclass"
                       " and not tgisinternal").fetchone()[0] == 0
    assert edb.execute("select count(*) from pg_rules where tablename = 'location_pings'").fetchone()[0] == 0


def test_other_tables_and_officer_rows_untouched(edb):
    old_day = edb.execute("select (public.ist_today() - 40)::date").fetchone()[0]
    att = edb.execute("insert into public.attendance (officer_id, work_date, beat, distributor_name, checked_in_at)"
                      " values (%s, %s, 'B', 'D', now() - interval '40 days') returning id", (O, old_day)).fetchone()[0]
    edb.execute("insert into public.daily_reports (officer_id, work_date, summary, sent_via, sent_at)"
                " values (%s, %s, '{\"pings\": 3}'::jsonb, 'auto', now() - interval '40 days')", (O, old_day))
    for i in range(3):
        edb.execute("insert into public.location_pings (officer_id, lat, lng, recorded_at, source)"
                    " values (%s, 1, 1, now() - interval '40 days' + %s * interval '1 minute', 'web')", (O, i))
    before = table_counts(edb)
    snap = edb.execute("select summary::text, sent_at from public.daily_reports where officer_id = %s",
                       (O,)).fetchone()
    assert purge(edb) == 3
    assert table_counts(edb) == before
    assert edb.execute("select summary::text, sent_at from public.daily_reports where officer_id = %s",
                       (O,)).fetchone() == snap
    assert edb.execute("select count(*) from public.attendance where id = %s", (att,)).fetchone()[0] == 1
    assert edb.execute("select count(*) from public.profiles where id = %s", (O,)).fetchone()[0] == 1


# ---- concurrency with add_pings ------------------------------------------------------------------

def test_purge_in_open_transaction_does_not_block_or_eat_add_pings(edb):
    uid = officer(edb, "ret_conc")
    edb.execute("insert into public.attendance (officer_id, work_date, beat, distributor_name, checked_in_at,"
                " work_started_at) values (%s, public.ist_today(), 'B', 'D', now() - interval '3 hours',"
                " now() - interval '2 hours')", (uid,))
    for i in range(50):
        edb.execute("insert into public.location_pings (officer_id, lat, lng, recorded_at, source)"
                    " values (%s, 12.97, 77.59, now() - interval '35 days' + %s * interval '1 minute', 'web')",
                    (uid, i))

    purger = connect(dbname=DB)
    purger.autocommit = False
    purger.execute("set lock_timeout = '5s'")
    assert purger.execute("select public.purge_old_pings()").fetchone()[0] == 50  # row locks held, not committed

    results, errors = [], []

    def add(k):
        try:
            s = Session(DB, "authenticated", uid)
            s.conn.execute("set lock_timeout = '5s'")
            t0 = time.time()
            pts = [{"lat": 12.97 + 0.0001 * j, "lng": 77.59, "acc": 10,
                    "t": f"{_iso(edb, -(k * 600 + j * 30 + 60))}"} for j in range(5)]
            results.append(s.one("select public.add_pings(%s::jsonb)", (Jsonb(pts),)))
            results.append(time.time() - t0)
            s.close()
        except Exception as e:  # noqa: BLE001
            errors.append(e)

    threads = [threading.Thread(target=add, args=(k,)) for k in range(3)]
    for t in threads:
        t.start()
    for t in threads:
        t.join(15)
    assert not any(t.is_alive() for t in threads), "add_pings blocked behind an open purge"
    assert not errors, errors
    accepted = sum(r["accepted"] for r in results if isinstance(r, dict))
    assert accepted == 15
    assert all(r < 5 for r in results if isinstance(r, float))
    purger.commit()
    purger.close()
    assert count(edb, f"officer_id = '{uid}' and recorded_at > now() - interval '1 day'") == 15
    assert count(edb, f"officer_id = '{uid}'") == 15


def _iso(conn, seconds):
    return conn.execute("select to_char((now() + %s * interval '1 second') at time zone 'UTC',"
                        " 'YYYY-MM-DD\"T\"HH24:MI:SS.US\"Z\"')", (seconds,)).fetchone()[0]


def test_two_concurrent_purges_do_not_deadlock(edb):
    edb.execute("insert into public.location_pings (officer_id, lat, lng, recorded_at, source)"
                " select %s, 1, 1, now() - interval '40 days' + g * interval '1 second', 'web'"
                " from generate_series(1, 2000) g", (O,))
    out, errors = [], []

    def run():
        try:
            with connect(dbname=DB) as c:
                c.execute("set lock_timeout = '10s'")
                out.append(purge(c))
        except Exception as e:  # noqa: BLE001
            errors.append(e)

    ts = [threading.Thread(target=run) for _ in range(2)]
    for t in ts:
        t.start()
    for t in ts:
        t.join(20)
    assert not errors, errors
    assert sorted(out) == [0, 2000] or sum(out) == 2000
    assert count(edb) == 0


# ---- search_path hijack --------------------------------------------------------------------------

def test_search_path_hijack_cannot_redirect_delete(edb):
    edb.execute("drop schema if exists evil cascade; create schema evil")
    edb.execute("create table evil.location_pings (recorded_at timestamptz)")
    edb.execute("insert into evil.location_pings values (now() - interval '400 days')")
    edb.execute("create function evil.now() returns timestamptz language sql as $$ select 'infinity'::timestamptz $$")
    edb.execute("insert into public.location_pings (officer_id, lat, lng, recorded_at, source) values"
                " (%s, 1, 1, now() - interval '1 day', 'web'), (%s, 1, 1, now() - interval '31 days', 'web')", (O, O))
    edb.execute("create temp table location_pings (recorded_at timestamptz)")
    edb.execute("insert into pg_temp.location_pings values (now() - interval '400 days')")
    try:
        edb.execute("set search_path = pg_temp, evil, public")
        assert purge(edb) == 1
        assert edb.execute("select count(*) from evil.location_pings").fetchone()[0] == 1
        assert edb.execute("select count(*) from pg_temp.location_pings").fetchone()[0] == 1
        assert edb.execute("select count(*) from public.location_pings").fetchone()[0] == 1
    finally:
        edb.execute("reset search_path")
        edb.execute("drop table pg_temp.location_pings")
        edb.execute("drop schema evil cascade")


def test_function_config_pins_empty_search_path(edb):
    _, secdef, cfg = edb.execute(ACL).fetchone()
    assert secdef is True
    assert cfg in ('{search_path=""}', '{"search_path=\\"\\""}'), cfg


# ---- privileges ----------------------------------------------------------------------------------

@pytest.mark.parametrize("role,uid", [("anon", None), ("authenticated", O), ("authenticated", ADMIN),
                                      ("service_role", None)])
def test_execute_denied(edb, role, uid):
    s = Session(DB, role, uid)
    try:
        assert s.err("select public.purge_old_pings()").sqlstate == "42501"
    finally:
        s.close()


def test_admin_jwt_with_role_claim_still_denied(edb):
    s = Session(DB, "authenticated", ADMIN)
    try:
        s.conn.execute("select set_config('request.jwt.claims', %s, false)",
                       ('{"sub": "%s", "role": "authenticated", "app_metadata": {"role": "admin"}}' % ADMIN,))
        assert s.one("select public.is_admin()") is True
        assert s.err("select public.purge_old_pings()").sqlstate == "42501"
    finally:
        s.close()


def test_no_api_role_or_public_has_execute(edb):
    for role in ("anon", "authenticated", "service_role", "fa_session"):
        assert edb.execute("select has_function_privilege(%s, 'public.purge_old_pings()', 'execute')",
                           (role,)).fetchone()[0] is False, role
    acl = edb.execute(ACL).fetchone()[0]
    assert acl is not None and not re.search(r"[{,]=", acl), acl  # no PUBLIC entry
    assert re.findall(r"[{,](\w+)=", acl) == ["postgres"], acl  # owner only


# ---- re-run --------------------------------------------------------------------------------------

def test_rerun_keeps_grants_and_behaviour(edb):
    before = edb.execute(ACL).fetchone()
    apply_sql(edb, M012)
    apply_sql(edb, M012)
    assert edb.execute(ACL).fetchone() == before
    assert edb.execute("select count(*) from pg_proc where proname = 'purge_old_pings'").fetchone()[0] == 1
    for role in ("anon", "authenticated", "service_role"):
        assert edb.execute("select has_function_privilege(%s, 'public.purge_old_pings()', 'execute')",
                           (role,)).fetchone()[0] is False, role


def test_rerun_without_pg_cron_creates_no_cron_schema(edb):
    apply_sql(edb, M012)
    assert edb.execute("select to_regclass('cron.job')").fetchone()[0] is None


# ---- performance ---------------------------------------------------------------------------------

def test_purge_100k_rows_under_3s(edb):
    edb.execute("insert into public.location_pings (officer_id, lat, lng, recorded_at, source)"
                " select %s, 1, 1, now() - interval '31 days' - g * interval '1 second', 'web'"
                " from generate_series(1, 100000) g", (O,))
    edb.execute("insert into public.location_pings (officer_id, lat, lng, recorded_at, source)"
                " select %s, 1, 1, now() - g * interval '1 second', 'app' from generate_series(1, 1000) g", (O,))
    edb.execute("analyze public.location_pings")
    t0 = time.perf_counter()
    n = purge(edb)
    took = time.perf_counter() - t0
    assert n == 100000
    assert count(edb) == 1000
    assert took < 3.0, f"purge of 100k rows took {took:.2f}s"
