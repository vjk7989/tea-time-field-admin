"""Behavioural tests of 009_reports.sql on a real PostgreSQL (see scripts/pgtest)."""
import uuid

import pytest

from conftest import MIGRATIONS, apply_sql
from test_migrations_live import START_WORK, add_user, do_check_in, ist_day, msg, put_object, visit

pytestmark = pytest.mark.pglive

ADMIN_R = str(uuid.uuid4())
# F finishes, S started, K only checked in, N never checks in
F, S, K, N = (str(uuid.uuid4()) for _ in range(4))


def checkin(session, uid, start):
    s = session("authenticated", uid)
    do_check_in(s, uid, put_object(s, "checkin-selfies", uid))
    if start:
        s.one(START_WORK)
    return s


@pytest.fixture(scope="module")
def world(admin_conn, session):
    add_user(admin_conn, ADMIN_R, "boss_r", role="admin")
    for uid, name in ((F, "rep_fin"), (S, "rep_start"), (K, "rep_in"), (N, "rep_none")):
        add_user(admin_conn, uid, name)
    sf = checkin(session, F, True)
    checkin(session, S, True)
    checkin(session, K, False)
    return {"fin": sf.one("select public.finish_work()")}


def test_officer_not_admin(world, session):
    o = session("authenticated", S)
    assert msg(o.err("select * from public.reports_for_day(%s::date)", (ist_day(),))) == "not_admin"
    assert msg(o.err("select public.mark_report_read(%s)", (world["fin"]["id"],))) == "not_admin"
    assert o.err("select public.auto_reports()").sqlstate == "42501"
    assert session("anon").err("select public.auto_reports()").sqlstate == "42501"


def test_list_includes_all_active_officers(world, session):
    a = session("authenticated", ADMIN_R)
    rows = dict(a.q("select officer_id::text, status from public.reports_for_day(%s::date)", (ist_day(),)))
    assert rows[F] == "sent"
    assert rows[S] == "working"
    assert rows[K] == "checked_in"
    assert rows[N] == "not_checked_in"


def test_mark_read_idempotent_and_not_found(world, session):
    a = session("authenticated", ADMIN_R)
    rid = world["fin"]["id"]
    first = a.one("select public.mark_report_read(%s)", (rid,))
    assert first["read_at"]
    assert a.one("select public.mark_report_read(%s)", (rid,))["read_at"] == first["read_at"]
    assert msg(a.err("select public.mark_report_read(%s)", (str(uuid.uuid4()),))) == "not_found"


def test_auto_reports(world, admin_conn, session):
    q = "select id, summary, sent_via from public.daily_reports where officer_id = %s"
    before = admin_conn.execute(q, (F,)).fetchone()
    # the shared db may hold other started officers without a report (other modules): count them all
    pending = admin_conn.execute(
        "select count(*) from public.attendance a where a.work_date = public.ist_today()"
        " and a.work_started_at is not null and not exists (select 1 from public.daily_reports r"
        " where r.officer_id = a.officer_id and r.work_date = a.work_date)").fetchone()[0]
    assert pending >= 1
    # every attendance of today without a report is covered, including K who never tapped Start work
    pending = admin_conn.execute(
        "select count(*) from public.attendance a where a.work_date between public.ist_today() - 1 and public.ist_today()"
        " and not exists (select 1 from public.daily_reports r"
        " where r.officer_id = a.officer_id and r.work_date = a.work_date)").fetchone()[0]
    assert admin_conn.execute("select public.auto_reports()").fetchone()[0] == pending
    reps = dict(admin_conn.execute(
        "select officer_id::text, sent_via::text from public.daily_reports"
        " where work_date = %s::date and officer_id in (%s, %s, %s, %s)", (ist_day(), F, S, K, N)).fetchall())
    assert reps == {F: "finish", S: "auto", K: "auto"}
    ended = "select work_ended_at is not null from public.attendance where officer_id = %s"
    assert admin_conn.execute(ended, (S,)).fetchone()[0]
    assert not admin_conn.execute(ended, (K,)).fetchone()[0]  # never started: no work_ended_at invented
    assert admin_conn.execute(q, (F,)).fetchone() == before  # finish report not overwritten
    assert admin_conn.execute("select public.auto_reports()").fetchone()[0] == 0
    # finish_work after the auto report returns it; still one row
    assert session("authenticated", S).one("select public.finish_work()")["sent_via"] == "auto"
    assert admin_conn.execute("select count(*) from public.daily_reports where officer_id = %s",
                              (S,)).fetchone()[0] == 1
    a = session("authenticated", ADMIN_R)
    assert a.one("select status from public.reports_for_day(%s::date) where officer_id = %s",
                 (ist_day(), S)) == "auto_sent"


def test_009_reapplies(admin_conn):
    apply_sql(admin_conn, next(m for m in MIGRATIONS if m.name == "009_reports.sql"))
    # 009 redefines auto_reports/reports_for_day; put the later 013 definitions back for the tests below
    apply_sql(admin_conn, next(m for m in MIGRATIONS if m.name == "013_fx1.sql"))


def test_auto_reports_backfills_yesterday_and_past_day_keeps_deactivated(world, admin_conn, session):
    g = str(uuid.uuid4())
    add_user(admin_conn, g, "fx_gone")
    admin_conn.execute(
        "insert into public.attendance (officer_id, work_date, beat, distributor_name, checked_in_at, work_started_at)"
        " values (%s, public.ist_today() - 1, 'Beat 1', 'Dist', now() - interval '1 day', now() - interval '1 day')", (g,))
    admin_conn.execute("select public.auto_reports()")
    q = "select sent_via::text, sent_at from public.daily_reports where officer_id = %s"
    first = admin_conn.execute(q, (g,)).fetchall()
    assert [r[0] for r in first] == ["auto"]
    admin_conn.execute("select public.auto_reports()")
    assert admin_conn.execute(q, (g,)).fetchall() == first
    admin_conn.execute("update public.profiles set active = false where id = %s", (g,))
    yday = admin_conn.execute("select (public.ist_today() - 1)::text").fetchone()[0]
    a = session("authenticated", ADMIN_R)
    sql = "select status from public.reports_for_day(%s::date) where officer_id = %s"
    assert a.one(sql, (yday, g)) == "auto_sent"
    assert a.q(sql, (ist_day(), g)) == []


def test_order_totals_today(world, admin_conn, session):
    h = str(uuid.uuid4())
    add_user(admin_conn, h, "fx_sales")
    assert msg(session("authenticated", h).err("select * from public.order_totals_today()")) == "not_admin"
    s = checkin(session, h, True)
    visit(s, h, str(uuid.uuid4()), "f" * 64)
    visit(s, h, str(uuid.uuid4()), "e" * 64)
    a = session("authenticated", ADMIN_R)
    rows = dict(a.q("select officer_id::text, order_value from public.order_totals_today()"))
    assert float(rows[h]) == 3000


def test_order_totals_today_ist_day_boundaries(world, admin_conn, session):
    """23:59:59 IST yesterday is out, 00:00:00 IST today is in (the day is cut in SQL, not in the route)."""
    b = str(uuid.uuid4())
    add_user(admin_conn, b, "fx_bound")
    shop = admin_conn.execute(
        "insert into public.shops (name, shopkeeper_name, phone_enc, phone_hash, created_at)"
        " values ('S', 'K', 'enc', %s, '2000-01-01 00:00+00') returning id", (uuid.uuid4().hex * 2,)).fetchone()[0]
    today = admin_conn.execute("select public.ist_today()::text").fetchone()[0]
    yday = admin_conn.execute("select (public.ist_today() - 1)::text").fetchone()[0]
    for day, ts, value in ((yday, f"{yday} 23:59:59", 1000), (today, f"{today} 00:00:00", 250)):
        att = admin_conn.execute(
            "insert into public.attendance (officer_id, work_date, beat, distributor_name)"
            " values (%s, %s::date, 'b', 'd') returning id", (b, day)).fetchone()[0]
        admin_conn.execute(
            "insert into public.visits (attendance_id, client_key, shop_id, officer_id, outcome, order_notes,"
            " order_value, created_at) values (%s, gen_random_uuid(), %s, %s, 'order', 'n', %s,"
            " %s::timestamp at time zone 'Asia/Kolkata')", (att, shop, b, value, ts))
    a = session("authenticated", ADMIN_R)
    rows = dict(a.q("select officer_id::text, order_value from public.order_totals_today()"))
    assert float(rows[b]) == 250
