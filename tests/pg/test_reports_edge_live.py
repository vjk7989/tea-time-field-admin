"""Edge-case behavioural tests of 009_reports.sql on a real PostgreSQL 17 (see scripts/pgtest).

Complements test_reports_live.py. Runs in its own database (fa_reports_edge) so the global effect of
auto_reports() cannot leak into other modules. Attendance rows are inserted directly as superuser so
work dates and timestamps around the IST day boundary are exact.
"""
import threading
import time
import uuid

import psycopg
import pytest

from conftest import MIGRATIONS, apply_sql, connect, make_db
from test_migrations_live import add_user, msg

pytestmark = pytest.mark.pglive

DB = "fa_reports_edge"
FUNCS = {"reports_for_day": "date", "mark_report_read": "uuid", "auto_reports": ""}
ADMIN, ADMIN_OFF = str(uuid.uuid4()), str(uuid.uuid4())


@pytest.fixture(scope="module")
def edb():
    conn = make_db(DB)
    add_user(conn, ADMIN, "edge_boss", role="admin")
    add_user(conn, ADMIN_OFF, "edge_boss_off", role="admin")
    conn.execute("update public.profiles set active = false where id = %s", (ADMIN_OFF,))
    yield conn
    conn.close()
    with connect() as c:
        c.execute(f"drop database if exists {DB} with (force)")


@pytest.fixture(scope="module")
def dbname(edb):
    return DB


def officer(conn, name, active=True):
    uid = str(uuid.uuid4())
    add_user(conn, uid, f"{name}_{uid[:6]}")
    if not active:
        conn.execute("update public.profiles set active = false where id = %s", (uid,))
    return uid


def attend(conn, uid, day, checked_in_at=None, started=False, ended=False):
    return conn.execute(
        "insert into public.attendance (officer_id, work_date, beat, distributor_name, checked_in_at,"
        " work_started_at, work_ended_at) values (%s, %s::date, 'B', 'D', coalesce(%s::timestamptz, now()),"
        " case when %s then now() - interval '2 hours' end, case when %s then now() - interval '1 hour' end)"
        " returning id::text", (uid, day, checked_in_at, started, ended)).fetchone()[0]


def today(conn):
    return conn.execute("select public.ist_today()::text").fetchone()[0]


def shift(conn, days):
    return conn.execute("select (public.ist_today() + %s)::text", (days,)).fetchone()[0]


def statuses(sess, day, ids):
    rows = sess.q("select officer_id::text, status from public.reports_for_day(%s::date)", (day,))
    return {o: s for o, s in rows if o in ids}


def reports(conn, uid):
    return conn.execute("select id::text, work_date::text, sent_via::text, sent_at, summary"
                        " from public.daily_reports where officer_id = %s order by work_date", (uid,)).fetchall()


def drain(conn):
    conn.execute("select public.auto_reports()")


def wait_blocked(conn, pid, timeout=10):
    end = time.time() + timeout
    while time.time() < end:
        if conn.execute("select wait_event_type = 'Lock' from pg_stat_activity where pid = %s",
                        (pid,)).fetchone()[0]:
            return True
        time.sleep(0.05)
    return False


# ---- IST day boundaries (2.9) ---------------------------------------------------------------------

@pytest.mark.parametrize("utc, ist_date", [
    ("2026-01-15 18:29:59+00", "2026-01-15"),   # 23:59:59 IST
    ("2026-01-15 18:30:00+00", "2026-01-16"),   # 00:00:00 IST
    ("2026-01-15 00:00:00+00", "2026-01-15"),   # 05:30 IST, UTC date already equal
    ("2026-01-14 23:59:59+00", "2026-01-15"),   # UTC still yesterday
])
def test_ist_today_body_at_boundaries(edb, utc, ist_date):
    src = edb.execute("select prosrc from pg_proc where oid = 'public.ist_today()'::regprocedure").fetchone()[0]
    assert "now()" in src
    clocked = src.replace("now()", f"'{utc}'::timestamptz")
    assert edb.execute(f"select ({clocked})::text").fetchone()[0] == ist_date


@pytest.mark.parametrize("tz", ["UTC", "America/Los_Angeles", "Pacific/Kiritimati"])
def test_ist_today_ignores_session_time_zone(edb, tz):
    edb.execute(f"set time zone '{tz}'")
    try:
        assert edb.execute("select public.ist_today() = ((now() at time zone 'UTC')"
                           " + interval '5 hours 30 minutes')::date").fetchone()[0]
    finally:
        edb.execute("reset time zone")


def test_reports_for_day_2359_vs_0000_ist(edb, session):
    late, early = officer(edb, "late"), officer(edb, "early")
    attend(edb, late, "2026-01-15", "2026-01-15 23:59:59+05:30")
    attend(edb, early, "2026-01-16", "2026-01-16 00:00:00+05:30")
    a = session("authenticated", ADMIN)
    assert statuses(a, "2026-01-15", {late, early}) == {late: "checked_in", early: "not_checked_in"}
    assert statuses(a, "2026-01-16", {late, early}) == {late: "not_checked_in", early: "checked_in"}


def test_reports_for_day_null_date(edb, session):
    o = officer(edb, "nul")
    attend(edb, o, today(edb), started=True)
    rows = session("authenticated", ADMIN).q(
        "select officer_id::text, status, attendance_id, report_id from public.reports_for_day(null)")
    mine = [r for r in rows if r[0] == o]
    assert mine == [(o, "not_checked_in", None, None)]
    assert {r[1] for r in rows} == {"not_checked_in"}


def test_reports_for_day_future_date_all_not_checked_in(edb, session):
    o = officer(edb, "fut")
    attend(edb, o, today(edb), started=True)
    a = session("authenticated", ADMIN)
    rows = a.q("select status from public.reports_for_day(%s::date)", (shift(edb, 1),))
    active = edb.execute("select count(*) from public.profiles where role = 'officer' and active").fetchone()[0]
    assert len(rows) == active and {r[0] for r in rows} == {"not_checked_in"}


def test_reports_for_day_one_row_per_officer_active_or_who_worked(edb, session):
    on, off = officer(edb, "on"), officer(edb, "off", active=False)
    day = shift(edb, -3)
    attend(edb, off, day, started=True)
    a = session("authenticated", ADMIN)
    ids = [r[0] for r in a.q("select officer_id::text from public.reports_for_day(%s::date)", (day,))]
    assert len(ids) == len(set(ids))
    assert on in ids and off in ids  # deactivated but worked that day
    assert ADMIN not in ids and ADMIN_OFF not in ids
    edb.execute("update public.profiles set active = true where id = %s", (off,))
    try:
        assert statuses(a, day, {off}) == {off: "working"}
    finally:
        edb.execute("update public.profiles set active = false where id = %s", (off,))


def test_inactive_admin_and_no_jwt_are_not_admin(edb, session):
    for s in (session("authenticated", ADMIN_OFF), session("authenticated")):
        assert msg(s.err("select * from public.reports_for_day(%s::date)", (today(edb),))) == "not_admin"
        assert msg(s.err("select public.mark_report_read(%s)", (str(uuid.uuid4()),))) == "not_admin"


# ---- auto_reports (AC3, AC5) ------------------------------------------------------------------------

def test_checked_in_only_day_is_auto_reported_idempotently(edb, session):
    drain(edb)
    k, k1 = officer(edb, "nostart"), officer(edb, "nostart_y")
    attend(edb, k, today(edb))
    attend(edb, k1, shift(edb, -1))
    assert edb.execute("select public.auto_reports()").fetchone()[0] == 2
    for o, day in ((k, today(edb)), (k1, shift(edb, -1))):
        (rep,) = reports(edb, o)
        assert rep[1] == day and rep[2] == "auto"
        s_ = rep[4]
        assert s_["work_started_at"] is None and s_["work_ended_at"] is None
        assert s_["visits"] == 0 and s_["orders"] == 0 and float(s_["km"]) == 0 and s_["visit_list"] == []
    assert edb.execute("select count(*) from public.attendance where officer_id in (%s, %s)"
                       " and work_ended_at is not null", (k, k1)).fetchone()[0] == 0
    assert statuses(session("authenticated", ADMIN), today(edb), {k}) == {k: "auto_sent"}
    snap = {o: reports(edb, o) for o in (k, k1)}
    assert edb.execute("select public.auto_reports()").fetchone()[0] == 0
    assert {o: reports(edb, o) for o in (k, k1)} == snap  # same rows, sent_at kept


def test_only_ist_today_and_yesterday_are_processed(edb):
    drain(edb)
    y, t = officer(edb, "yday"), officer(edb, "tmrw")
    attend(edb, y, shift(edb, -1), started=True)
    attend(edb, t, shift(edb, 1), started=True)
    assert edb.execute("select public.auto_reports()").fetchone()[0] == 1  # today and yesterday only
    assert len(reports(edb, y)) == 1 and reports(edb, t) == []


def test_ended_without_report_keeps_work_ended_at(edb, session):
    drain(edb)
    o = officer(edb, "endednorep")
    attend(edb, o, today(edb), started=True, ended=True)
    ended = edb.execute("select work_ended_at from public.attendance where officer_id = %s", (o,)).fetchone()[0]
    assert edb.execute("select public.auto_reports()").fetchone()[0] == 1
    assert edb.execute("select work_ended_at from public.attendance where officer_id = %s", (o,)).fetchone()[0] == ended
    (rep,) = reports(edb, o)
    assert rep[2] == "auto" and rep[4]["work_ended_at"] is not None
    assert session("authenticated", o).one("select public.finish_work()")["id"] == rep[0]


def test_inactive_officer_started_today_still_auto_reported(edb):
    # AC3: every attendance of ist_today() without a report
    drain(edb)
    o = officer(edb, "gone")
    attend(edb, o, today(edb), started=True)
    edb.execute("update public.profiles set active = false where id = %s", (o,))
    assert edb.execute("select public.auto_reports()").fetchone()[0] == 1
    assert [r[2] for r in reports(edb, o)] == ["auto"]


def test_twice_is_idempotent(edb):
    drain(edb)
    o1, o2 = officer(edb, "twice1"), officer(edb, "twice2")
    for o in (o1, o2):
        attend(edb, o, today(edb), started=True)
    assert edb.execute("select public.auto_reports()").fetchone()[0] == 2
    snap = {o: (reports(edb, o), edb.execute("select work_ended_at from public.attendance where officer_id = %s",
                                             (o,)).fetchone()[0]) for o in (o1, o2)}
    assert edb.execute("select public.auto_reports()").fetchone()[0] == 0
    for o in (o1, o2):
        assert (reports(edb, o), edb.execute("select work_ended_at from public.attendance where officer_id = %s",
                                             (o,)).fetchone()[0]) == snap[o]
        assert len(snap[o][0]) == 1


def test_one_failure_does_not_stop_others(edb):
    drain(edb)
    bad, good1, good2 = officer(edb, "bad"), officer(edb, "good1"), officer(edb, "good2")
    for o in (good1, bad, good2):
        attend(edb, o, today(edb), started=True)
    edb.execute(f"""
        create function public.t_boom() returns trigger language plpgsql as $$
        begin
          if new.officer_id = '{bad}'::uuid then raise exception 'boom'; end if;
          return new;
        end $$;
        create trigger t_boom before insert on public.daily_reports for each row execute function public.t_boom();""")
    notices = []
    handler = lambda d: notices.append(d.message_primary)  # noqa: E731
    edb.add_notice_handler(handler)
    try:
        assert edb.execute("select public.auto_reports()").fetchone()[0] == 2
    finally:
        edb.execute("drop trigger t_boom on public.daily_reports; drop function public.t_boom();")
        edb.remove_notice_handler(handler)
    assert reports(edb, bad) == []
    assert [r[2] for r in reports(edb, good1)] == ["auto"] and [r[2] for r in reports(edb, good2)] == ["auto"]
    # the failed officer's work_ended_at update was rolled back with its subtransaction
    assert edb.execute("select work_ended_at from public.attendance where officer_id = %s", (bad,)).fetchone()[0] is None
    assert any(bad in n and "boom" in n for n in notices), notices
    # next run picks the failed one up
    assert edb.execute("select public.auto_reports()").fetchone()[0] == 1


# ---- races with finish_work (AC5) -----------------------------------------------------------------

def test_race_finish_first_auto_waits(edb, session):
    drain(edb)
    o = officer(edb, "race1")
    attend(edb, o, today(edb), started=True)
    s = session("authenticated", o)
    s.conn.execute("begin")
    assert s.one("select public.finish_work()")["sent_via"] == "finish"
    cron = connect(dbname=DB)
    out = {}
    t = threading.Thread(target=lambda: out.setdefault("n", cron.execute("select public.auto_reports()").fetchone()[0]))
    t.start()
    try:
        assert wait_blocked(edb, cron.info.backend_pid), "auto_reports did not wait on the attendance row lock"
        s.conn.execute("commit")
        t.join(10)
    finally:
        cron.close()
    assert out["n"] == 0
    assert [r[2] for r in reports(edb, o)] == ["finish"]


def test_race_auto_first_finish_waits(edb, session):
    drain(edb)
    o = officer(edb, "race2")
    attend(edb, o, today(edb), started=True)
    cron = connect(dbname=DB)
    cron.execute("begin")
    assert cron.execute("select public.auto_reports()").fetchone()[0] == 1
    s = session("authenticated", o)
    out = {}
    t = threading.Thread(target=lambda: out.setdefault("r", s.one("select public.finish_work()")))
    t.start()
    try:
        assert wait_blocked(edb, s.conn.info.backend_pid), "finish_work did not wait on the attendance row lock"
        cron.execute("commit")
        t.join(10)
    finally:
        cron.close()
    assert out["r"]["sent_via"] == "auto"
    assert [r[2] for r in reports(edb, o)] == ["auto"]


# ---- mark_report_read (AC2) -----------------------------------------------------------------------

def test_mark_read_other_day_and_null(edb, session):
    o = officer(edb, "oldrep")
    day = shift(edb, -5)
    attend(edb, o, day, started=True, ended=True)
    rid = edb.execute("select (public.build_daily_report(%s, %s::date, 'finish'))->>'id'", (o, day)).fetchone()[0]
    a = session("authenticated", ADMIN)
    got = a.one("select public.mark_report_read(%s)", (rid,))
    assert got["id"] == rid and got["work_date"] == day and got["read_at"]
    assert a.one("select read_at is not null from public.reports_for_day(%s::date) where officer_id = %s", (day, o))
    assert a.one("select read_at from public.reports_for_day(%s::date) where officer_id = %s",
                 (today(edb), o)) is None
    assert msg(a.err("select public.mark_report_read(null)")) == "not_found"
    assert a.err("select public.mark_report_read('not-a-uuid')").sqlstate == "22P02"


# ---- grants and pg_proc (2.11) --------------------------------------------------------------------

def priv(conn, role, fn):
    return conn.execute("select has_function_privilege(%s, %s, 'execute')",
                        (role, f"public.{fn}({FUNCS[fn]})")).fetchone()[0]


def acls(conn):
    return conn.execute("select proname, proacl::text from pg_proc where pronamespace = 'public'::regnamespace"
                        " and proname = any(%s) order by 1", (list(FUNCS),)).fetchall()


@pytest.mark.parametrize("fn, expected", [
    ("reports_for_day", {"anon": False, "authenticated": True}),
    ("mark_report_read", {"anon": False, "authenticated": True}),
    ("auto_reports", {"anon": False, "authenticated": False}),
])
def test_role_privileges(edb, fn, expected):
    assert {r: priv(edb, r, fn) for r in expected} == expected
    assert not edb.execute("select exists (select 1 from pg_proc p, aclexplode(p.proacl) x"
                           " where p.oid = %s::regprocedure and x.grantee = 0)",
                           (f"public.{fn}({FUNCS[fn]})",)).fetchone()[0], "PUBLIC has execute"


def test_auto_reports_not_executable_by_service_role(edb):
    # 2.11 "Not executable by any API role"; Supabase default privileges grant service_role execute.
    assert priv(edb, "service_role", "auto_reports") is False


def test_behavioural_grants_per_caller(edb, session):
    o = officer(edb, "gr")
    callers = {"anon": session("anon"), "officer": session("authenticated", o),
               "admin": session("authenticated", ADMIN)}
    day = today(edb)
    for who, s in callers.items():
        e = s.err("select public.auto_reports()")
        assert e.sqlstate == "42501", who
    assert callers["anon"].err("select * from public.reports_for_day(%s::date)", (day,)).sqlstate == "42501"
    assert callers["anon"].err("select public.mark_report_read(%s)", (str(uuid.uuid4()),)).sqlstate == "42501"
    assert msg(callers["officer"].err("select * from public.reports_for_day(%s::date)", (day,))) == "not_admin"
    assert callers["admin"].q("select 1 from public.reports_for_day(%s::date) limit 1", (day,))


def test_pg_proc_definer_search_path_volatility(edb):
    rows = edb.execute("select proname, prosecdef, proconfig, provolatile from pg_proc"
                       " where pronamespace = 'public'::regnamespace and proname = any(%s)",
                       (list(FUNCS),)).fetchall()
    got = {r[0]: r[1:] for r in rows}
    assert set(got) == set(FUNCS)  # exactly one overload each
    for n, (sec, cfg, vol) in got.items():
        assert sec is True, n
        assert cfg == ['search_path=""'], (n, cfg)
    assert got["reports_for_day"][2] == "s"
    assert got["mark_report_read"][2] == "v" and got["auto_reports"][2] == "v"


def test_rerun_009_keeps_grants_and_schedules_nothing_without_cron(edb):
    before = acls(edb)
    path = next(m for m in MIGRATIONS if m.name == "009_reports.sql")
    apply_sql(edb, path)
    apply_sql(edb, path)
    assert acls(edb) == before
    assert edb.execute("select count(*) from pg_proc where pronamespace = 'public'::regnamespace"
                       " and proname = any(%s)", (list(FUNCS),)).fetchone()[0] == 3
    has_cron = edb.execute("select exists (select 1 from pg_extension where extname = 'pg_cron')").fetchone()[0]
    if has_cron:
        assert edb.execute("select count(*) from cron.job where jobname = 'fa-auto-reports'").fetchone()[0] == 1
    else:
        assert edb.execute("select to_regclass('cron.job')").fetchone()[0] is None
