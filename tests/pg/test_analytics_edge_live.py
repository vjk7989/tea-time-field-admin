"""Edge-case behavioural tests of 010_analytics.sql on a real PostgreSQL 17 (see scripts/pgtest).

Complements test_analytics_live.py. Runs in its own database (fa_analytics_edge) so the global
totals (daily, new_shops) are exact and the shared fa_test counts are not disturbed. Rows are
inserted as superuser so created_at sits exactly on the IST day boundaries. Results are parsed with
Decimal so numeric precision is checked without float drift.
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

DB = "fa_analytics_edge"
ADMIN, ADMIN_OFF = str(uuid.uuid4()), str(uuid.uuid4())
KEYS = {"from", "to", "days", "per_officer", "daily", "new_shops"}


@pytest.fixture(scope="module")
def edb():
    conn = make_db(DB)
    add_user(conn, ADMIN, "an_edge_boss", role="admin")
    add_user(conn, ADMIN_OFF, "an_edge_boss_off", role="admin")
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
    edb.execute("delete from public.photos")
    edb.execute("delete from public.visits")
    edb.execute("delete from public.daily_reports")
    edb.execute("delete from public.attendance")
    edb.execute("delete from public.shops")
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


def shop(conn, at=None):
    return conn.execute(
        "insert into public.shops (name, shopkeeper_name, phone_enc, phone_hash, created_at)"
        " values ('S', 'K', 'enc', %s, coalesce(%s::timestamptz, now())) returning id::text",
        (uuid.uuid4().hex * 2, at)).fetchone()[0]


def visit(conn, uid, ist_ts, outcome="order", value=None, shop_id=None):
    """Insert a visit at an IST wall-clock timestamp ('YYYY-MM-DD HH:MM:SS')."""
    day = ist_ts[:10]
    att = conn.execute(
        "insert into public.attendance (officer_id, work_date, beat, distributor_name)"
        " values (%s, %s::date, 'b', 'd') on conflict (officer_id, work_date) do update set beat = 'b'"
        " returning id", (uid, day)).fetchone()[0]
    conn.execute(
        "insert into public.visits (attendance_id, client_key, shop_id, officer_id, outcome, order_notes,"
        " order_value, created_at) values (%s, gen_random_uuid(), %s, %s, %s::public.visit_outcome, 'n', %s,"
        " %s::timestamp at time zone 'Asia/Kolkata')",
        (att, shop_id or shop(conn, "2000-01-01 00:00+00"), uid, outcome, value, ist_ts))


def call(sess, n):
    """analytics(n) parsed with Decimal (no float drift)."""
    txt = sess.one("select public.analytics(%s)::text", (n,))
    return json.loads(txt, parse_float=Decimal)


def per(r):
    return {p["officer_id"]: p for p in r["per_officer"]}


def ist(d, hms):
    return f"{d.isoformat()} {hms}"


@pytest.fixture
def admin(session):
    return session("authenticated", ADMIN)


# ---- p_days validation and error order (AC1, accepted decision) ----------------------------------

@pytest.mark.parametrize("bad", ["null", "0", "-7", "-1", "6", "8", "29", "31", "89", "91", "2147483647"])
def test_bad_p_days_rejected(edb, admin, bad):
    assert msg(admin.err(f"select public.analytics({bad}::int)")) == "bad_input"


@pytest.mark.parametrize("n", [7, 30, 90])
def test_allowed_p_days_shape(edb, admin, n):
    r = call(admin, n)
    assert set(r) == KEYS
    assert r["days"] == n
    t = today(edb)
    assert r["to"] == t.isoformat()
    assert r["from"] == (t - timedelta(days=n - 1)).isoformat()


def test_bigint_argument_is_not_silently_narrowed(edb, admin):
    assert admin.err("select public.analytics(7::bigint)").sqlstate == "42883"


@pytest.mark.parametrize("bad", ["null", "0", "8", "91", "-7"])
def test_non_admin_with_bad_p_days_gets_not_admin(edb, session, bad):
    o = officer(edb, "ord")
    assert msg(session("authenticated", o).err(f"select public.analytics({bad}::int)")) == "not_admin"
    assert msg(session("authenticated", ADMIN_OFF).err(f"select public.analytics({bad}::int)")) == "not_admin"
    assert session("anon").err(f"select public.analytics({bad}::int)").sqlstate == "42501"


# ---- grants and catalog (2.11) -------------------------------------------------------------------

def test_role_matrix(edb, session):
    o = officer(edb, "gr")
    off = officer(edb, "gr_off", active=False)
    assert session("anon").err("select public.analytics(7)").sqlstate == "42501"
    assert msg(session("authenticated").err("select public.analytics(7)")) == "not_admin"  # no JWT sub
    assert msg(session("authenticated", o).err("select public.analytics(7)")) == "not_admin"
    assert msg(session("authenticated", off).err("select public.analytics(7)")) == "not_admin"
    assert msg(session("authenticated", ADMIN_OFF).err("select public.analytics(7)")) == "not_admin"
    assert set(call(session("authenticated", ADMIN), 7)) == KEYS


def test_pg_proc_definer_search_path_volatility_acl(edb):
    row = edb.execute(
        "select prosecdef, proconfig, provolatile, prorettype::regtype::text, pronargs,"
        " has_function_privilege('anon', p.oid, 'execute'),"
        " has_function_privilege('authenticated', p.oid, 'execute'),"
        " exists (select 1 from aclexplode(p.proacl) a where a.grantee = 0)"
        " from pg_proc p where p.oid = 'public.analytics(int)'::regprocedure").fetchone()
    assert row[0] is True
    assert row[1] == ['search_path=""']
    assert row[2] == "s"
    assert row[3] == "jsonb" and row[4] == 1
    assert row[5] is False and row[6] is True
    assert row[7] is False  # no PUBLIC grant
    assert edb.execute("select count(*) from pg_proc where proname = 'analytics'"
                       " and pronamespace = 'public'::regnamespace").fetchone()[0] == 1


def test_search_path_hijack_has_no_effect(edb, session):
    """A caller's search_path cannot redirect the definer's lookups."""
    edb.execute("create schema if not exists evil")
    edb.execute("create or replace function evil.ist_today() returns date language sql as $$ select date '2000-01-01' $$")
    edb.execute("grant usage on schema evil to authenticated")
    a = session("authenticated", ADMIN)
    a.conn.execute("set search_path = evil, public")
    try:
        assert call(a, 7)["to"] == today(edb).isoformat()
    finally:
        edb.execute("drop schema evil cascade")


# ---- IST window edges (AC1, 2.9) -----------------------------------------------------------------

@pytest.mark.parametrize("n", [7, 30, 90])
def test_first_day_boundary(clean, admin, n):
    t = today(clean)
    first = t - timedelta(days=n - 1)
    o = officer(clean, "edge")
    visit(clean, o, ist(first - timedelta(days=1), "23:59:59"), "order", 1000)   # just outside
    visit(clean, o, ist(first, "00:00:00"), "order", 7)                          # first instant inside
    r = call(admin, n)
    assert per(r)[o]["visits"] == 1 and per(r)[o]["order_value"] == Decimal("7")
    assert r["daily"][0]["date"] == first.isoformat()
    assert r["daily"][0]["visits"] == 1 and r["daily"][0]["order_value"] == Decimal("7")
    assert sum(d["visits"] for d in r["daily"]) == 1


def test_today_edges(clean, admin):
    t = today(clean)
    o = officer(clean, "tod")
    visit(clean, o, ist(t, "00:00:00"), "order", 1)
    visit(clean, o, ist(t, "23:59:59"), "order", 2)       # still today in IST (future instant)
    visit(clean, o, ist(t + timedelta(days=1), "00:00:00"), "order", 4)  # tomorrow: excluded
    r = call(admin, 7)
    assert r["daily"][-1] == {"date": t.isoformat(), "visits": 2, "orders": 2, "order_value": Decimal("3")}
    assert per(r)[o]["visits"] == 2 and per(r)[o]["order_value"] == Decimal("3")


def test_ist_midnight_visit_is_bucketed_by_ist_not_utc(clean, admin):
    """00:10 IST is 18:40 UTC the previous day: it must land on the IST date."""
    t = today(clean)
    d = t - timedelta(days=3)
    o = officer(clean, "utc")
    visit(clean, o, ist(d, "00:10:00"), "not_converted")
    visit(clean, o, ist(d - timedelta(days=1), "23:50:00"), "not_converted")
    by_day = {x["date"]: x["visits"] for x in call(admin, 7)["daily"]}
    assert by_day[d.isoformat()] == 1
    assert by_day[(d - timedelta(days=1)).isoformat()] == 1


@pytest.mark.parametrize("tz", ["UTC", "America/Los_Angeles", "Pacific/Kiritimati", "Asia/Kolkata"])
def test_session_time_zone_does_not_change_result(clean, session, tz):
    t = today(clean)
    o = officer(clean, "tz")
    visit(clean, o, ist(t - timedelta(days=6), "00:00:00"), "order", 5)
    visit(clean, o, ist(t, "23:59:59"), "order", 6)
    a = session("authenticated", ADMIN)
    base = call(a, 7)
    a.conn.execute(f"set time zone '{tz}'")
    assert call(a, 7) == base
    assert base["daily"][0]["visits"] == 1 and base["daily"][-1]["visits"] == 1


# ---- per_officer ---------------------------------------------------------------------------------

def test_officer_population(clean, admin):
    act = officer(clean, "act")
    zero = officer(clean, "zero")
    gone_in = officer(clean, "gone_in", active=False)
    gone_out = officer(clean, "gone_out", active=False)
    gone_idle = officer(clean, "gone_idle", active=False)
    t = today(clean)
    visit(clean, act, ist(t, "10:00:00"), "order", Decimal("10.25"))
    visit(clean, gone_in, ist(t - timedelta(days=6), "00:00:00"), "order", Decimal("4.50"))
    visit(clean, gone_in, ist(t, "11:00:00"), "not_converted")
    visit(clean, gone_out, ist(t - timedelta(days=7), "23:59:59"), "order", 99)  # only visit: outside
    r = call(admin, 7)
    p = per(r)
    assert act in p and zero in p
    assert gone_in in p, "inactive officer with visits in the window not listed"
    assert p[gone_in]["visits"] == 2 and p[gone_in]["orders"] == 1
    assert p[gone_in]["order_value"] == Decimal("4.50") and p[gone_in]["conversion"] == Decimal("0.5")
    assert gone_out not in p, "inactive officer with only an out-of-window visit listed"
    assert gone_idle not in p, "inactive officer without visits listed"
    assert ADMIN not in p and ADMIN_OFF not in p, "admin listed"
    assert p[zero] == {"officer_id": zero, "full_name": p[zero]["full_name"], "visits": 0, "orders": 0,
                       "order_value": 0, "conversion": 0}
    roles = dict(clean.execute("select id::text, role::text from public.profiles").fetchall())
    assert {roles[i] for i in p} == {"officer"}
    for f in ("visits", "orders", "order_value"):
        assert sum(d[f] for d in r["daily"]) == sum(x[f] for x in r["per_officer"]), f


def test_admin_with_visits_never_listed_and_totals_still_match(clean, admin):
    """A visit row owned by an admin (direct insert, or an officer later promoted) is not listed."""
    o = officer(clean, "tot_o")
    boss = officer(clean, "boss2", role="admin")
    t = today(clean)
    visit(clean, o, ist(t, "10:00:00"), "order", 10)
    visit(clean, boss, ist(t, "10:05:00"), "order", 7)
    r = call(admin, 7)
    assert boss not in per(r), "admin listed"
    for f in ("visits", "orders", "order_value"):
        assert sum(d[f] for d in r["daily"]) == sum(x[f] for x in r["per_officer"]), f


def test_per_officer_sorted_by_name_then_id(clean, admin):
    officer(clean, "zzz")
    officer(clean, "aaa")
    rows = [(x["full_name"], x["officer_id"]) for x in call(admin, 7)["per_officer"]]
    assert rows == sorted(rows)


def test_per_officer_empty_array_when_no_active_officers(clean, admin):
    was = [r[0] for r in clean.execute("update public.profiles set active = false"
                                       " where role = 'officer' and active returning id").fetchall()]
    try:
        r = call(admin, 7)
        assert r["per_officer"] == []
        assert len(r["daily"]) == 7
    finally:
        clean.execute("update public.profiles set active = true where id = any(%s)", (was,))


# ---- visits, orders, order_value -----------------------------------------------------------------

def test_not_converted_counts_as_visit_not_order(clean, admin):
    o = officer(clean, "nc")
    t = today(clean)
    visit(clean, o, ist(t, "09:00:00"), "not_converted")
    visit(clean, o, ist(t, "09:10:00"), "not_converted", 999)  # stray value must not be summed
    visit(clean, o, ist(t, "09:20:00"), "order", 50)
    r = call(admin, 7)
    assert per(r)[o]["visits"] == 3 and per(r)[o]["orders"] == 1
    assert per(r)[o]["order_value"] == Decimal("50")
    assert r["daily"][-1]["order_value"] == Decimal("50")


def test_null_and_zero_order_values(clean, admin):
    a, b = officer(clean, "nul"), officer(clean, "zer")
    t = today(clean)
    visit(clean, a, ist(t, "09:00:00"), "order", None)
    visit(clean, a, ist(t, "09:01:00"), "order", None)
    visit(clean, b, ist(t, "09:00:00"), "order", 0)
    visit(clean, b, ist(t, "09:01:00"), "order", None)
    visit(clean, b, ist(t, "09:02:00"), "order", Decimal("12.34"))
    r = call(admin, 7)
    p = per(r)
    assert p[a]["orders"] == 2 and p[a]["order_value"] == 0 and p[a]["order_value"] is not None
    assert p[b]["orders"] == 3 and p[b]["order_value"] == Decimal("12.34")
    assert r["daily"][-1]["order_value"] == Decimal("12.34")
    assert all(d["order_value"] is not None for d in r["daily"])


def test_numeric_precision_no_float_drift(clean, admin):
    o = officer(clean, "prec")
    t = today(clean)
    for i in range(10):
        visit(clean, o, ist(t, f"10:{i:02d}:00"), "order", Decimal("0.10"))
    visit(clean, o, ist(t, "11:00:00"), "order", Decimal("9999999999.99"))  # numeric(12,2) max
    visit(clean, o, ist(t, "11:01:00"), "order", Decimal("0.01"))
    r = call(admin, 7)
    want = Decimal("1.00") + Decimal("9999999999.99") + Decimal("0.01")
    assert per(r)[o]["order_value"] == want
    assert r["daily"][-1]["order_value"] == want
    txt = admin.one("select (public.analytics(7)->'daily'->-1->>'order_value')")
    assert txt == "10000000001.00"


@pytest.mark.parametrize("orders, nc, conv", [
    (1, 2, "0.3333"), (2, 1, "0.6667"), (1, 0, "1"), (0, 3, "0"), (1, 6, "0.1429"), (2, 2, "0.5"),
])
def test_conversion_rounding(clean, admin, orders, nc, conv):
    o = officer(clean, "cv")
    t = today(clean)
    for i in range(orders):
        visit(clean, o, ist(t, f"08:{i:02d}:00"), "order", 1)
    for i in range(nc):
        visit(clean, o, ist(t, f"09:{i:02d}:00"), "not_converted")
    c = per(call(admin, 7))[o]["conversion"]
    assert c == Decimal(conv)
    assert -c.as_tuple().exponent <= 4


# ---- daily array (AC2) ---------------------------------------------------------------------------

@pytest.mark.parametrize("n", [7, 30, 90])
def test_daily_exactly_n_ascending_no_gaps(clean, admin, n):
    o = officer(clean, "dd")
    t = today(clean)
    visit(clean, o, ist(t - timedelta(days=n // 2), "12:00:00"), "order", 3)
    r = call(admin, n)
    days = [date.fromisoformat(d["date"]) for d in r["daily"]]
    assert len(days) == n == len(set(days))
    assert days[0].isoformat() == r["from"] and days[-1].isoformat() == r["to"]
    assert all(b - a == timedelta(days=1) for a, b in zip(days, days[1:]))
    assert all(set(d) == {"date", "visits", "orders", "order_value"} for d in r["daily"])
    assert sum(d["visits"] for d in r["daily"]) == 1


def test_daily_totals_match_per_officer_for_active_officers(clean, admin):
    a, b = officer(clean, "tot_a"), officer(clean, "tot_b")
    t = today(clean)
    for k in range(5):
        visit(clean, a, ist(t - timedelta(days=k), "10:00:00"), "order", Decimal("1.5"))
        visit(clean, b, ist(t - timedelta(days=k), "11:00:00"), "not_converted")
    r = call(admin, 7)
    for f in ("visits", "orders", "order_value"):
        assert sum(d[f] for d in r["daily"]) == sum(p[f] for p in r["per_officer"]), f


# ---- new_shops -----------------------------------------------------------------------------------

@pytest.mark.parametrize("n", [7, 30])
def test_new_shops_window(clean, admin, n):
    t = today(clean)
    first = t - timedelta(days=n - 1)
    assert call(admin, n)["new_shops"] == 0
    for at in (ist(first - timedelta(days=1), "23:59:59"),  # out
               ist(first, "00:00:00"),                        # in
               ist(t, "12:00:00"),                            # in
               ist(t, "23:59:59"),                            # in
               ist(t + timedelta(days=1), "00:00:00")):       # out
        clean.execute("insert into public.shops (name, shopkeeper_name, phone_enc, phone_hash, created_at)"
                      " values ('S', 'K', 'e', %s, %s::timestamp at time zone 'Asia/Kolkata')",
                      (uuid.uuid4().hex * 2, at))
    assert call(admin, n)["new_shops"] == 3


# ---- re-run --------------------------------------------------------------------------------------

def test_010_rerun_is_idempotent(edb, session):
    m = next(m for m in MIGRATIONS if m.name == "010_analytics.sql")
    acl = lambda: edb.execute("select proacl::text, proconfig, prosecdef from pg_proc"  # noqa: E731
                              " where oid = 'public.analytics(int)'::regprocedure").fetchone()
    before = acl()
    apply_sql(edb, m)
    apply_sql(edb, m)
    assert acl() == before
    assert edb.execute("select count(*) from pg_proc where proname = 'analytics'").fetchone()[0] == 1
    assert session("anon").err("select public.analytics(7)").sqlstate == "42501"
    assert set(call(session("authenticated", ADMIN), 7)) == KEYS


# ---- performance sanity --------------------------------------------------------------------------

def test_perf_5k_visits_under_2s(clean, session):
    officers = [officer(clean, f"perf{i}") for i in range(10)]
    s = shop(clean, "2000-01-01 00:00+00")
    clean.execute(
        "insert into public.attendance (officer_id, work_date, beat, distributor_name)"
        " select o::uuid, public.ist_today() - d, 'b', 'd' from unnest(%s::text[]) o, generate_series(0, 89) d",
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
    t0 = time.perf_counter()
    r = call(a, 90)
    elapsed = time.perf_counter() - t0
    assert elapsed < 2.0, f"analytics(90) took {elapsed:.3f}s on {total} visits"
    assert sum(d["visits"] for d in r["daily"]) == total
    assert sum(d["orders"] for d in r["daily"]) == total // 2
    assert sum(d["order_value"] for d in r["daily"]) == Decimal("12.34") * (total // 2)
