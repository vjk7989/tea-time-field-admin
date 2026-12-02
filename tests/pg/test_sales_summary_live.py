"""Behavioural tests of 011_sales_summary.sql on a real PostgreSQL (own database: shared counts stay intact)."""
import uuid

import pytest

from conftest import Session, make_db
from test_migrations_live import add_user, msg

pytestmark = pytest.mark.pglive

DB = "fa_sales"
ADMIN_S, O1, O2, OI = (str(uuid.uuid4()) for _ in range(4))  # OI: inactive, no visits
SHOP = str(uuid.uuid4())
Q = "select public.sales_summary(%s::date, %s::date, %s::uuid)"


@pytest.fixture(scope="module")
def conn():
    c = make_db(DB)
    yield c
    c.close()


@pytest.fixture(scope="module")
def world(conn):
    add_user(conn, ADMIN_S, "boss_sales", role="admin")
    for uid, n in ((O1, "sales_one"), (O2, "sales_two"), (OI, "sales_off")):
        add_user(conn, uid, n)
    conn.execute("update public.profiles set active = false where id = %s", (OI,))
    conn.execute("insert into public.shops (id, name, shopkeeper_name, phone_enc, phone_hash, created_by)"
                 " values (%s, 'S', 'K', 'e', %s, %s)", (SHOP, "s" * 64, O1))
    today = conn.execute("select public.ist_today()").fetchone()[0]
    att = {}
    for day in (0, 40):
        att[day] = conn.execute(
            "insert into public.attendance (officer_id, work_date, beat, distributor_name)"
            " values (%s, %s::date - %s, 'b', 'd') returning id", (O1, today, day)).fetchone()[0]
    att2 = conn.execute("insert into public.attendance (officer_id, work_date, beat, distributor_name)"
                        " values (%s, %s, 'b', 'd') returning id", (O2, today)).fetchone()[0]
    ins = ("insert into public.visits (attendance_id, client_key, shop_id, officer_id, outcome, order_notes,"
           " order_value, created_at) values (%s, gen_random_uuid(), %s, %s, %s::public.visit_outcome, 'n', %s,"
           " (%s::date - %s + %s::time) at time zone 'Asia/Kolkata')")
    for a, o, oc, val, day, t in ((att[0], O1, "order", 100, 0, "00:10"), (att[0], O1, "not_converted", None, 0, "12:00"),
                                  (att[40], O1, "order", 500, 40, "12:00"), (att2, O2, "order", 70, 0, "12:00")):
        conn.execute(ins, (a, SHOP, o, oc, val, today, day, t))
    return {"today": today}


@pytest.fixture
def admin(conn, world):
    s = Session(DB, "authenticated", ADMIN_S)
    yield s
    s.close()


def test_auth_and_bad_input(conn, world, admin):
    t = world["today"]
    o = Session(DB, "authenticated", O1)
    assert msg(o.err(Q, (t, t, None))) == "not_admin"
    o.close()
    an = Session(DB, "anon")
    assert an.err(Q, (t, t, None)).sqlstate == "42501"
    an.close()
    assert msg(admin.err(Q, (None, t, None))) == "bad_input"
    assert msg(admin.err(Q, (t, None, None))) == "bad_input"
    assert msg(admin.err("select public.sales_summary(%s::date, %s::date - 1)", (t, t))) == "bad_input"
    assert msg(admin.err("select public.sales_summary(%s::date, %s::date + 1)", (t, t))) == "bad_input"
    assert msg(admin.err(Q, ("2019-12-31", t, None))) == "bad_input"
    assert msg(admin.err("select public.sales_summary(%s::date - 731, %s::date)", (t, t))) == "bad_input"
    assert admin.one("select public.sales_summary(%s::date - 730, %s::date)", (t, t))["visits"] == 4


def test_totals_and_per_officer(world, admin):
    t = world["today"]
    r = admin.one(Q, (t, t, None))
    assert (r["visits"], r["orders"], float(r["order_value"]), float(r["conversion"])) == (3, 2, 170, round(2 / 3, 4))
    assert r["new_shops"] == 1 and r["from"] == str(t) == r["to"]
    po = {p["officer_id"]: p for p in r["per_officer"]}
    assert set(po) == {O1, O2}  # inactive without visits absent, admin absent
    assert po[O1]["visits"] == 2 and po[O2]["orders"] == 1
    assert sum(p["visits"] for p in r["per_officer"]) == r["visits"]
    r40 = admin.one("select public.sales_summary(%s::date - 60, %s::date)", (t, t))
    assert r40["visits"] == 4 and float(r40["order_value"]) == 670


def test_officer_filter_and_unknown(world, admin):
    t = world["today"]
    r = admin.one(Q, (t, t, O1))
    assert "per_officer" not in r and r["visits"] == 2 and float(r["order_value"]) == 100 and r["new_shops"] == 1
    assert admin.one(Q, (t, t, O2))["new_shops"] == 0
    z = admin.one(Q, (t, t, str(uuid.uuid4())))
    assert (z["visits"], z["orders"], float(z["order_value"]), float(z["conversion"]), z["new_shops"]) == (0, 0, 0, 0, 0)
    assert admin.one(Q, (t, t, ADMIN_S))["visits"] == 0  # an admin id counts nothing
