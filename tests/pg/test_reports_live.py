"""Behavioural tests of 009_reports.sql on a real PostgreSQL (see scripts/pgtest)."""
import uuid

import pytest

from conftest import MIGRATIONS, apply_sql
from test_migrations_live import START_WORK, add_user, do_check_in, ist_day, msg, put_object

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
    assert admin_conn.execute("select public.auto_reports()").fetchone()[0] == pending
    reps = dict(admin_conn.execute(
        "select officer_id::text, sent_via::text from public.daily_reports"
        " where work_date = %s::date and officer_id in (%s, %s, %s, %s)", (ist_day(), F, S, K, N)).fetchall())
    assert reps == {F: "finish", S: "auto"}
    ended = "select work_ended_at is not null from public.attendance where officer_id = %s"
    assert admin_conn.execute(ended, (S,)).fetchone()[0]
    assert not admin_conn.execute(ended, (K,)).fetchone()[0]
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
