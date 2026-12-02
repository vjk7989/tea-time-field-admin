"""Edge-case behavioural tests of 011_sales_summary.sql on a real PostgreSQL 17 (see scripts/pgtest).

Complements test_sales_summary_live.py. Runs in its own database (fa_sales_edge) so global totals
(visits, new_shops) are exact. sales_summary is SECURITY INVOKER, so these tests focus on how RLS
interacts with it: the admin JWT must see every officer's rows, a non-admin must be stopped before
any table is read, anon has no execute. Rows are inserted as superuser so created_at sits exactly on
IST day boundaries. Results are parsed with Decimal so numeric precision is checked without drift.
"""
import json
import time
import uuid
from datetime import date, timedelta
from decimal import Decimal

import pytest

from conftest import MIGRATIONS, apply_sql, connect, make_db
from test_migrations_live import add_user, msg

pytestmark = pytest.mark.pglive

DB = "fa_sales_edge"
ADMIN, ADMIN_OFF = str(uuid.uuid4()), str(uuid.uuid4())
BASE_KEYS = {"from", "to", "visits", "orders", "order_value", "conversion", "new_shops"}
Q = "select public.sales_summary(%s::date, %s::date, %s::uuid)::text"


@pytest.fixture(scope="module")
def edb():
    conn = make_db(DB)
    add_user(conn, ADMIN, "ss_edge_boss", role="admin")
    add_user(conn, ADMIN_OFF, "ss_edge_boss_off", role="admin")
    conn.execute("update public.profiles set active = false where id = %s", (ADMIN_OFF,))
    yield conn
    conn.close()
    with connect() as c:
        c.execute(f"drop database if exists {DB} with (force)")


@pytest.fixture(scope="module")
def dbname(edb):
    return DB


@pytest.fixture
def clean(edb):
    """Empty the fact tables so global totals start at zero."""
    for t in ("photos", "visits", "daily_reports", "attendance", "shops"):
        edb.execute(f"delete from public.{t}")
    return edb


# ---- helpers -------------------------------------------------------------------------------------

def officer(conn, name, active=True, role=None):
    uid = str(uuid.uuid4())
    add_user(conn, uid, f"{name}_{uid[:6]}", role=role)
    if not active:
        conn.execute("update public.profiles set active = false where id = %s", (uid,))
    return uid


def today(conn):
    return conn.execute("select public.ist_today()").fetchone()[0]


def shop(conn, ist_ts="2000-01-01 00:00:00", by=None):
    """Insert a shop created at an IST wall-clock timestamp."""
    return conn.execute(
        "insert into public.shops (name, shopkeeper_name, phone_enc, phone_hash, created_by, created_at)"
        " values ('S', 'K', 'enc', %s, %s, %s::timestamp at time zone 'Asia/Kolkata') returning id::text",
        (uuid.uuid4().hex * 2, by, ist_ts)).fetchone()[0]


def visit(conn, uid, ist_ts, outcome="order", value=None):
    """Insert a visit at an IST wall-clock timestamp ('YYYY-MM-DD HH:MM:SS')."""
    att = conn.execute(
        "insert into public.attendance (officer_id, work_date, beat, distributor_name)"
        " values (%s, %s::date, 'b', 'd') on conflict (officer_id, work_date) do update set beat = 'b'"
        " returning id", (uid, ist_ts[:10])).fetchone()[0]
    conn.execute(
        "insert into public.visits (attendance_id, client_key, shop_id, officer_id, outcome, order_notes,"
        " order_value, created_at) values (%s, gen_random_uuid(), %s, %s, %s::public.visit_outcome, 'n', %s,"
        " %s::timestamp at time zone 'Asia/Kolkata')",
        (att, shop(conn), uid, outcome, value, ist_ts))


def call(sess, frm, to, off=None):
    return json.loads(sess.one(Q, (frm, to, off)), parse_float=Decimal)


def per(r):
    return {p["officer_id"]: p for p in r["per_officer"]}


def ist(d, hms):
    return f"{d.isoformat()} {hms}"


def scans(sess, rel):
    return sess.one("select coalesce(seq_scan, 0) + coalesce(idx_scan, 0) from pg_stat_xact_user_tables"
                    " where relid = %s::regclass", (rel,))


@pytest.fixture
def admin(session):
    return session("authenticated", ADMIN)


# ---- RLS interplay (AC1, accepted decision: security invoker + explicit not_admin) ---------------

def test_admin_jwt_sees_every_officers_rows_totals_not_filtered(clean, session, admin):
    d = today(clean) - timedelta(days=5)
    o1, o2 = officer(clean, "rls_a"), officer(clean, "rls_b")
    oi = officer(clean, "rls_off", active=False)
    for o, n in ((o1, 3), (o2, 2), (oi, 4)):
        for k in range(n):
            visit(clean, o, ist(d, f"1{k}:00:00"), "order" if k % 2 == 0 else "not_converted",
                  10 if k % 2 == 0 else None)
    truth = clean.execute("select count(*) from public.visits").fetchone()[0]
    assert truth == 9
    # same rows visible to the admin JWT directly, and to an officer only their own
    assert admin.one("select count(*) from public.visits") == truth
    assert session("authenticated", o1).one("select count(*) from public.visits") == 3
    r = call(admin, d, d)
    assert r["visits"] == truth and r["orders"] == 2 + 1 + 2
    assert r["order_value"] == Decimal("50")
    assert {k: v["visits"] for k, v in per(r).items()} == {o1: 3, o2: 2, oi: 4}
    assert call(admin, d, d, oi)["visits"] == 4  # inactive officer's rows still visible to admin


def test_officer_gets_not_admin_before_any_table_is_read(clean, session, admin):
    t = today(clean)
    o = officer(clean, "noread")
    visit(clean, o, ist(t, "10:00:00"))
    s = session("authenticated", o)
    with s.conn.transaction():
        v0, s0 = scans(s, "public.visits"), scans(s, "public.shops")
        e = None
        try:
            with s.conn.transaction():
                s.conn.execute(Q, (t, t, None))
        except Exception as ex:  # noqa: BLE001
            e = ex
        assert e is not None and msg(e) == "not_admin"
        assert scans(s, "public.visits") == v0 and scans(s, "public.shops") == s0
    # positive control: the same probe does see reads for the admin
    with admin.conn.transaction():
        v0 = scans(admin, "public.visits")
        admin.conn.execute(Q, (t, t, None))
        assert scans(admin, "public.visits") > v0


@pytest.mark.parametrize("args", [(None, None), ("t", "t+1"), ("2019-12-31", "t"), ("t", "t-1"),
                                  ("infinity", "infinity")])
def test_non_admin_with_bad_input_gets_not_admin_first(clean, session, args):
    t = today(clean)
    conv = {"t": t, "t+1": t + timedelta(days=1), "t-1": t - timedelta(days=1)}
    a = [conv.get(x, x) for x in args]
    o = officer(clean, "ord")
    off = officer(clean, "ord_off", active=False)
    for uid in (o, off, ADMIN_OFF, None):
        assert msg(session("authenticated", uid).err(Q, (a[0], a[1], None))) == "not_admin"
    assert session("anon").err(Q, (a[0], a[1], None)).sqlstate == "42501"


def test_anon_is_42501_even_with_admin_sub(clean, session):
    t = today(clean)
    assert session("anon").err(Q, (t, t, None)).sqlstate == "42501"
    assert session("anon", ADMIN).err(Q, (t, t, None)).sqlstate == "42501"


def test_pg_proc_invoker_search_path_volatility_acl(edb):
    row = edb.execute(
        "select prosecdef, proconfig, provolatile, prorettype::regtype::text, pronargs, pronargdefaults,"
        " has_function_privilege('anon', p.oid, 'execute'),"
        " has_function_privilege('authenticated', p.oid, 'execute'),"
        " exists (select 1 from aclexplode(p.proacl) a where a.grantee = 0)"
        " from pg_proc p where p.oid = 'public.sales_summary(date, date, uuid)'::regprocedure").fetchone()
    assert row[0] is False  # security invoker
    assert row[1] == ['search_path=""']
    assert row[2] == "s"
    assert row[3] == "jsonb" and row[4] == 3 and row[5] == 1
    assert row[6] is False and row[7] is True
    assert row[8] is False  # no PUBLIC grant
    assert edb.execute("select count(*) from pg_proc where proname = 'sales_summary'"
                       " and pronamespace = 'public'::regnamespace").fetchone()[0] == 1


def test_search_path_hijack_has_no_effect(clean, session):
    """A caller's search_path cannot swap in a fake is_admin() or ist_today()."""
    clean.execute("create schema if not exists evil")
    clean.execute("create or replace function evil.is_admin() returns boolean language sql as $$ select true $$")
    clean.execute("create or replace function evil.ist_today() returns date language sql as $$ select date '2999-01-01' $$")
    clean.execute("grant usage on schema evil to authenticated")
    clean.execute("grant execute on all functions in schema evil to authenticated")
    try:
        t = today(clean)
        o = session("authenticated", officer(clean, "hij"))
        o.conn.execute("set search_path = evil, public")
        assert msg(o.err(Q, (t, t, None))) == "not_admin"
        a = session("authenticated", ADMIN)
        a.conn.execute("set search_path = evil, public")
        assert msg(a.err(Q, (t, t + timedelta(days=1), None))) == "bad_input"
    finally:
        clean.execute("drop schema evil cascade")


# ---- date validation (AC2, accepted decision: 731 inclusive ok, 732 rejected) --------------------

def test_from_equals_to_and_to_equals_today_allowed(clean, admin):
    t = today(clean)
    r = call(admin, t, t)
    assert set(r) == BASE_KEYS | {"per_officer"} and r["from"] == r["to"] == t.isoformat()
    r = call(admin, "2020-01-01", "2020-01-01")
    assert r["from"] == "2020-01-01" and r["visits"] == 0


@pytest.mark.parametrize("frm,to", [("2020-01-01", "2021-12-31"),   # 731 days, 2020 leap year
                                     ("2024-01-01", "2025-12-31"),   # 731 days incl. 2024-02-29
                                     ("2023-03-01", "2025-02-28")])  # 731 days incl. 2024-02-29
def test_731_inclusive_days_across_leap_day_allowed(clean, admin, frm, to):
    assert (date.fromisoformat(to) - date.fromisoformat(frm)).days + 1 == 731
    assert call(admin, frm, to)["from"] == frm


@pytest.mark.parametrize("frm,to", [("2020-01-01", "2022-01-01"),   # 732
                                     ("2023-12-31", "2025-12-31"),   # 732 incl. leap day
                                     ("2023-02-28", "2025-02-28")])  # 732 incl. leap day
def test_732_inclusive_days_rejected(clean, admin, frm, to):
    assert (date.fromisoformat(to) - date.fromisoformat(frm)).days + 1 == 732
    assert msg(admin.err(Q, (frm, to, None))) == "bad_input"


@pytest.mark.parametrize("frm,to", [
    (None, None), (None, "2024-01-01"), ("2024-01-01", None),
    ("2024-01-02", "2024-01-01"),                     # from > to by one day
    ("2019-12-31", "2019-12-31"),                     # floor, even with a 1-day span
    ("2019-12-31", "2020-01-01"),
    ("-infinity", "2024-01-01"), ("2024-01-01", "infinity"), ("infinity", "infinity"),
])
def test_bad_dates_rejected(clean, admin, frm, to):
    assert msg(admin.err(Q, (frm, to, None))) == "bad_input"


def test_to_tomorrow_rejected_even_with_one_day_span(clean, admin):
    t1 = today(clean) + timedelta(days=1)
    assert msg(admin.err(Q, (t1, t1, None))) == "bad_input"
    assert msg(admin.err(Q, (today(clean), t1, None))) == "bad_input"


# ---- IST day boundaries (2.9) --------------------------------------------------------------------

def test_both_range_edges_at_ist_midnight(clean, admin):
    t = today(clean)
    frm, to = t - timedelta(days=10), t - timedelta(days=3)
    o = officer(clean, "edge")
    visit(clean, o, ist(frm - timedelta(days=1), "23:59:59"), "order", 1000)  # outside
    visit(clean, o, ist(frm, "00:00:00"), "order", 1)                          # inside
    visit(clean, o, ist(to, "23:59:59"), "order", 2)                           # inside
    visit(clean, o, ist(to + timedelta(days=1), "00:00:00"), "order", 4000)   # outside
    r = call(admin, frm, to)
    assert (r["visits"], r["orders"], r["order_value"]) == (2, 2, Decimal("3"))
    assert per(r)[o]["visits"] == 2
    one = call(admin, frm, frm)
    assert one["visits"] == 1 and one["order_value"] == Decimal("1")


def test_today_edges(clean, admin):
    t = today(clean)
    o = officer(clean, "tod")
    visit(clean, o, ist(t, "00:00:00"), "order", 1)
    visit(clean, o, ist(t, "23:59:59"), "order", 2)                       # future instant, still today
    visit(clean, o, ist(t + timedelta(days=1), "00:00:00"), "order", 4)   # tomorrow: excluded
    visit(clean, o, ist(t - timedelta(days=1), "23:59:59"), "order", 8)   # yesterday: excluded
    r = call(admin, t, t)
    assert (r["visits"], r["order_value"]) == (2, Decimal("3"))


def test_leap_day_visit_counted(clean, admin):
    o = officer(clean, "leap")
    visit(clean, o, "2024-02-29 00:00:00", "order", 5)
    visit(clean, o, "2024-02-29 23:59:59", "order", 6)
    visit(clean, o, "2024-03-01 00:00:00", "order", 7)
    assert call(admin, "2024-02-29", "2024-02-29")["order_value"] == Decimal("11")
    assert call(admin, "2024-02-28", "2024-03-01")["visits"] == 3


@pytest.mark.parametrize("tz", ["UTC", "America/Los_Angeles", "Pacific/Kiritimati"])
def test_session_time_zone_does_not_change_result(clean, session, tz):
    d = today(clean) - timedelta(days=2)
    o = officer(clean, "tz")
    visit(clean, o, ist(d, "00:00:00"), "order", 5)
    visit(clean, o, ist(d, "23:59:59"), "order", 6)
    shop(clean, ist(d, "00:00:00"), o)
    a = session("authenticated", ADMIN)
    base = call(a, d, d)
    a.conn.execute(f"set time zone '{tz}'")
    assert call(a, d, d) == base
    assert base["visits"] == 2 and base["new_shops"] == 1


# ---- amounts (AC3) -------------------------------------------------------------------------------

def test_order_with_null_amount_counts_as_order_with_zero_value(clean, admin):
    d = today(clean) - timedelta(days=1)
    o = officer(clean, "nul")
    visit(clean, o, ist(d, "10:00:00"), "order", None)
    visit(clean, o, ist(d, "11:00:00"), "order", None)
    r = call(admin, d, d)
    assert (r["visits"], r["orders"], r["order_value"], r["conversion"]) == (2, 2, 0, 1)
    assert per(r)[o]["order_value"] == 0
    assert call(admin, d, d, o)["order_value"] == 0


def test_not_converted_stray_amount_excluded(clean, admin):
    d = today(clean) - timedelta(days=1)
    o = officer(clean, "stray")
    visit(clean, o, ist(d, "10:00:00"), "not_converted", 999)
    visit(clean, o, ist(d, "11:00:00"), "order", Decimal("0.01"))
    visit(clean, o, ist(d, "12:00:00"), "order", Decimal("0.02"))
    r = call(admin, d, d)
    assert (r["visits"], r["orders"], r["order_value"]) == (3, 2, Decimal("0.03"))
    assert r["conversion"] == Decimal("0.6667")
    assert per(r)[o]["order_value"] == Decimal("0.03")
    assert call(admin, d, d, o)["order_value"] == Decimal("0.03")


# ---- new_shops (AC3, AC4) ------------------------------------------------------------------------

def test_new_shops_one_officer_vs_all(clean, admin):
    t = today(clean)
    d = t - timedelta(days=4)
    o1, o2 = officer(clean, "ns_a"), officer(clean, "ns_b")
    shop(clean, ist(d, "00:00:00"), o1)
    shop(clean, ist(d, "23:59:59"), o1)
    shop(clean, ist(d, "12:00:00"), o2)
    shop(clean, ist(d, "12:00:00"), None)                              # no creator: only in "all"
    shop(clean, ist(d - timedelta(days=1), "23:59:59"), o1)            # outside
    shop(clean, ist(d + timedelta(days=1), "00:00:00"), o1)            # outside
    assert call(admin, d, d)["new_shops"] == 4
    assert call(admin, d, d, o1)["new_shops"] == 2
    assert call(admin, d, d, o2)["new_shops"] == 1
    assert call(admin, d, d, str(uuid.uuid4()))["new_shops"] == 0
    assert call(admin, d - timedelta(days=1), d + timedelta(days=1), o1)["new_shops"] == 4


def test_admin_id_filter_returns_all_zeros_even_with_admin_created_shop(clean, admin):
    """Accepted decision: an admin id returns zeros. A shop whose created_by is the admin must not leak in."""
    d = today(clean) - timedelta(days=1)
    visit(clean, ADMIN, ist(d, "10:00:00"), "order", 50)
    shop(clean, ist(d, "10:00:00"), ADMIN)
    r = call(admin, d, d, ADMIN)
    assert "per_officer" not in r
    assert (r["visits"], r["orders"], r["order_value"], r["conversion"]) == (0, 0, 0, 0)
    assert r["new_shops"] == 0


# ---- per_officer (AC3, accepted decisions) -------------------------------------------------------

def test_per_officer_population_and_sums_equal_totals(clean, admin):
    t = today(clean)
    d = t - timedelta(days=3)
    act0 = officer(clean, "zero")                          # active, no visits: listed with zeros
    act = officer(clean, "act")
    off_in = officer(clean, "off_in", active=False)        # inactive, visit in window: listed
    off_out = officer(clean, "off_out", active=False)      # inactive, visit only outside: absent
    visit(clean, act, ist(d, "09:00:00"), "order", Decimal("12.50"))
    visit(clean, act, ist(d, "10:00:00"), "not_converted", 7)
    visit(clean, off_in, ist(d, "11:00:00"), "order", None)
    visit(clean, off_out, ist(d - timedelta(days=1), "23:59:59"), "order", 99)
    visit(clean, ADMIN, ist(d, "12:00:00"), "order", 1000)  # admin-owned: never counted
    r = call(admin, d, d)
    p = per(r)
    active = {x[0] for x in clean.execute(
        "select id::text from public.profiles where role = 'officer' and active").fetchall()}
    assert set(p) == active | {off_in}  # all active (incl. act0, act) + inactive-with-visit
    assert {act0, act, off_in} <= set(p) and off_out not in p and ADMIN not in p
    assert p[act0] == {"officer_id": act0, "full_name": p[act0]["full_name"], "visits": 0, "orders": 0,
                       "order_value": 0, "conversion": 0}
    assert (r["visits"], r["orders"], r["order_value"]) == (3, 2, Decimal("12.50"))
    for k in ("visits", "orders", "order_value"):
        assert sum(x[k] for x in r["per_officer"]) == r[k], k


@pytest.mark.parametrize("which", ["unknown", "inactive", "active"])
def test_per_officer_absent_whenever_officer_given(clean, admin, which):
    t = today(clean)
    uid = {"unknown": str(uuid.uuid4()), "inactive": officer(clean, "pa", active=False),
           "active": officer(clean, "pb")}[which]
    r = call(admin, t, t, uid)
    assert set(r) == BASE_KEYS


def test_per_officer_is_array_of_all_active_officers_when_no_visits(clean, admin):
    t = today(clean)
    cnt = clean.execute("select count(*) from public.profiles where role = 'officer' and active").fetchone()[0]
    r = call(admin, t, t)
    assert isinstance(r["per_officer"], list) and len(r["per_officer"]) == cnt


# ---- re-run --------------------------------------------------------------------------------------

def test_011_rerun_is_idempotent(edb, session):
    m = next(m for m in MIGRATIONS if m.name == "011_sales_summary.sql")
    sig = "'public.sales_summary(date, date, uuid)'::regprocedure"
    snap = lambda: edb.execute(f"select proacl::text, proconfig, prosecdef, provolatile from pg_proc"  # noqa: E731
                               f" where oid = {sig}").fetchone()
    before = snap()
    apply_sql(edb, m)
    apply_sql(edb, m)
    assert snap() == before
    assert edb.execute("select count(*) from pg_proc where proname = 'sales_summary'").fetchone()[0] == 1
    t = today(edb)
    assert session("anon").err(Q, (t, t, None)).sqlstate == "42501"
    assert set(call(session("authenticated", ADMIN), t, t, str(uuid.uuid4()))) == BASE_KEYS


# ---- performance sanity --------------------------------------------------------------------------

def test_perf_5k_visits_over_120_days_under_2s(clean, session):
    officers = [officer(clean, f"perf{i}") for i in range(7)]
    s = shop(clean)
    clean.execute(
        "insert into public.attendance (officer_id, work_date, beat, distributor_name)"
        " select o::uuid, public.ist_today() - d, 'b', 'd' from unnest(%s::text[]) o, generate_series(0, 119) d",
        (officers,))
    clean.execute(
        "insert into public.visits (attendance_id, client_key, shop_id, officer_id, outcome, order_notes,"
        " order_value, created_at)"
        " select a.id, gen_random_uuid(), %s, a.officer_id,"
        "  (case when k %% 2 = 0 then 'order' else 'not_converted' end)::public.visit_outcome, 'n',"
        "  case when k %% 2 = 0 then 12.34 end,"
        "  (a.work_date + time '09:00' + k * interval '7 minutes') at time zone 'Asia/Kolkata'"
        " from public.attendance a cross join generate_series(1, 6) k where a.officer_id = any(%s::uuid[])",
        (s, officers))
    clean.execute("analyze public.visits")
    total = clean.execute("select count(*) from public.visits").fetchone()[0]
    assert total >= 5000
    a = session("authenticated", ADMIN)
    t = today(clean)
    frm = t - timedelta(days=119)
    t0 = time.perf_counter()
    r = call(a, frm, t)
    elapsed = time.perf_counter() - t0
    assert elapsed < 2.0, f"sales_summary(120 days) took {elapsed:.3f}s on {total} visits"
    assert r["visits"] == total and r["orders"] == total // 2
    assert r["order_value"] == Decimal("12.34") * (total // 2)
    t0 = time.perf_counter()
    one = call(a, frm, t, officers[0])
    elapsed = time.perf_counter() - t0
    assert elapsed < 2.0, f"sales_summary(120 days, one officer) took {elapsed:.3f}s"
    assert one["visits"] == total // 7
