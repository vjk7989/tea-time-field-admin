"""Behavioural tests of 010_analytics.sql on a real PostgreSQL (see scripts/pgtest)."""
import uuid

import pytest

from conftest import MIGRATIONS, apply_sql
from test_migrations_live import add_user, msg

pytestmark = pytest.mark.pglive

ADMIN_N, O1, O2, O3, O4 = (str(uuid.uuid4()) for _ in range(5))
SHOP = str(uuid.uuid4())


@pytest.fixture(scope="module")
def world(admin_conn):
    add_user(admin_conn, ADMIN_N, "boss_an", role="admin")
    add_user(admin_conn, O1, "an_one")
    add_user(admin_conn, O2, "an_two")  # no visits: must still be listed with zeros
    add_user(admin_conn, O3, "an_three")  # inactive, with a visit in the window
    add_user(admin_conn, O4, "an_four")  # inactive, no visits
    admin_conn.execute("update public.profiles set active = false where id in (%s, %s)", (O3, O4))
    admin_conn.execute("insert into public.shops (id, name, shopkeeper_name, phone_enc, phone_hash)"
                       " values (%s, 'AN shop', 'K', 'enc', %s)", (SHOP, "an" * 32))
    today = admin_conn.execute("select public.ist_today()").fetchone()[0]
    att = {}
    for day in (0, 10):  # today, and 10 days ago (outside the 7-day window)
        att[day] = admin_conn.execute(
            "insert into public.attendance (officer_id, work_date, beat, distributor_name)"
            " values (%s, %s::date - %s, 'b', 'd') returning id", (O1, today, day)).fetchone()[0]
    att3 = admin_conn.execute(
        "insert into public.attendance (officer_id, work_date, beat, distributor_name)"
        " values (%s, %s, 'b', 'd') returning id", (O3, today)).fetchone()[0]
    admin_conn.execute(
        "insert into public.visits (attendance_id, client_key, shop_id, officer_id, outcome, order_notes,"
        " order_value) values (%s, gen_random_uuid(), %s, %s, 'order', 'n', 40)", (att3, SHOP, O3))
    # 00:10 IST today (= previous UTC day) must count as today
    rows = [(0, "order", 100, "00:10"), (0, "not_converted", None, "12:00"), (10, "order", 500, "12:00")]
    for day, outcome, val, hhmm in rows:
        admin_conn.execute(
            "insert into public.visits (attendance_id, client_key, shop_id, officer_id, outcome, order_notes,"
            " order_value, created_at) values (%s, gen_random_uuid(), %s, %s, %s::public.visit_outcome,"
            " 'n', %s, (%s::date - %s + %s::time) at time zone 'Asia/Kolkata')",
            (att[day], SHOP, O1, outcome, val, today, day, hhmm))
    yield {"today": today}
    # this module runs before test_migrations_live on the shared db: leave no attendance/visits behind
    admin_conn.execute("delete from public.visits where officer_id in (%s, %s)", (O1, O3))
    admin_conn.execute("delete from public.attendance where officer_id in (%s, %s)", (O1, O3))
    admin_conn.execute("delete from public.shops where id = %s", (SHOP,))


def test_not_admin_and_bad_input(world, session):
    assert msg(session("authenticated", O1).err("select public.analytics(7)")) == "not_admin"
    assert session("anon").err("select public.analytics(7)").sqlstate == "42501"
    a = session("authenticated", ADMIN_N)
    for bad in ("0", "1", "8", "365", "null"):
        assert msg(a.err(f"select public.analytics({bad})")) == "bad_input"


def test_shape_and_zero_fill(world, session):
    a = session("authenticated", ADMIN_N)
    for n in (7, 30, 90):
        r = a.one("select public.analytics(%s)", (n,))
        assert len(r["daily"]) == n
        assert r["daily"][-1]["date"] == str(world["today"])
        assert set(r) >= {"per_officer", "daily", "new_shops"}
    r = a.one("select public.analytics(7)")
    assert r["daily"][-1]["visits"] == 3 and r["daily"][-1]["orders"] == 2  # O1 x2 + inactive O3
    assert sum(d["visits"] for d in r["daily"]) == 3
    assert all(d["visits"] == 0 for d in r["daily"][:-1])


def test_per_officer_and_window(world, session):
    a = session("authenticated", ADMIN_N)
    po = {p["officer_id"]: p for p in a.one("select public.analytics(7)")["per_officer"]}
    assert po[O1]["visits"] == 2 and po[O1]["orders"] == 1 and float(po[O1]["order_value"]) == 100
    assert float(po[O1]["conversion"]) == 0.5
    assert po[O2]["visits"] == 0 and float(po[O2]["conversion"]) == 0
    po30 = {p["officer_id"]: p for p in a.one("select public.analytics(30)")["per_officer"]}
    assert po30[O1]["visits"] == 3 and float(po30[O1]["order_value"]) == 600


def test_inactive_officers_and_totals(world, session):
    a = session("authenticated", ADMIN_N)
    r = a.one("select public.analytics(7)")
    ids = {p["officer_id"] for p in r["per_officer"]}
    assert O3 in ids and O4 not in ids and ADMIN_N not in ids
    for k in ("visits", "orders"):
        assert sum(p[k] for p in r["per_officer"]) == sum(d[k] for d in r["daily"])
    assert sum(float(p["order_value"]) for p in r["per_officer"]) == sum(float(d["order_value"]) for d in r["daily"])


def test_new_shops(world, session):
    a = session("authenticated", ADMIN_N)
    assert a.one("select public.analytics(7)")["new_shops"] >= 1


def test_010_reapplies(admin_conn):
    apply_sql(admin_conn, next(m for m in MIGRATIONS if m.name == "010_analytics.sql"))
