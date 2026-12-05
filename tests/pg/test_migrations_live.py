"""Behavioural tests of migrations 001..008 on a real PostgreSQL (see scripts/pgtest)."""
import uuid
from datetime import datetime, timedelta, timezone

import psycopg
import pytest
from psycopg.types.json import Jsonb

from conftest import MIGRATIONS, apply_sql, connect, make_db

pytestmark = pytest.mark.pglive

A, B, ADMIN, C = (str(uuid.uuid4()) for _ in range(4))
HASH_A, HASH_B = "a" * 64, "b" * 64
KEY_A, KEY_B = str(uuid.uuid4()), str(uuid.uuid4())

CHECK_IN = ("select public.check_in(%s, %s, %s, %s::public.joint_role, %s, %s::float8, %s::float8,"
            " %s::real, %s::timestamptz, %s)")
RECORD_VISIT = ("select public.record_visit(%s::uuid, %s, %s, %s, %s, %s, %s::float8, %s::float8,"
                " %s::public.visit_outcome, %s, %s::numeric, %s, %s, %s::jsonb)")
START_WORK = "select public.start_work(12.97::float8, 77.59::float8, 20::real, now() - interval '5 seconds')"


def add_user(conn, uid, username, role=None, meta_role=None):
    meta = {"username": username, "full_name": username.title()}
    if meta_role:
        meta["role"] = meta_role
    app = {"role": role} if role else {}
    conn.execute("insert into auth.users (id, email, raw_user_meta_data, raw_app_meta_data)"
                 " values (%s, %s, %s, %s)", (uid, username + "@x.test", Jsonb(meta), Jsonb(app)))


def ist_day():
    return (datetime.now(timezone.utc) + timedelta(hours=5, minutes=30)).strftime("%Y-%m-%d")


def put_object(s, bucket, uid, ext="jpg"):
    """Insert a storage.objects row as the officer (exercises the insert policy); return the DB path."""
    name = f"{uid}/{ist_day()}/{uuid.uuid4()}.{ext}"
    s.conn.execute("insert into storage.objects (bucket_id, name) values (%s, %s)", (bucket, name))
    return f"{bucket}/{name}"


def now():
    return datetime.now(timezone.utc)


def do_check_in(s, uid, selfie, beat="Beat 1"):
    return s.one(CHECK_IN, (beat, "Dist", False, None, None, 12.97, 77.59, 20, now(), selfie))


def photos(s, uid):
    return Jsonb([{"kind": k, "path": put_object(s, "visit-photos", uid), "lat": 12.97, "lng": 77.59,
                   "accuracy_m": 15, "taken_at": now().isoformat()}
                  for k in ("shop_front", "shop_banner", "shop_selfie")])


def visit(s, uid, key, phash, shop="Shop", pj=None, audio=None):
    return s.one(RECORD_VISIT, (key, shop, "Keeper", "Area", "enc", phash, 12.9701, 77.5901, "order",
                                "2 cartons", 1500, None, audio, pj or photos(s, uid)))


def pings(s, n=2):
    t0 = now()
    pts = [{"lat": 12.97 + 0.0001 * i, "lng": 77.59, "acc": 10,
            "t": (t0 + timedelta(seconds=28 * (i + 1))).isoformat()} for i in range(n)]  # >25 s dedupe gap, <= now+60 s
    return s.one("select public.add_pings(%s::jsonb)", (Jsonb(pts),))


def msg(e):
    assert e.sqlstate == "P0001", e
    return e.diag.message_primary


@pytest.fixture(scope="module")
def world(admin_conn, session):
    """Users A, B, admin, C (C never checks in); A and B run the full happy path."""
    add_user(admin_conn, A, "officer_a")
    add_user(admin_conn, B, "officer_b")
    add_user(admin_conn, ADMIN, "boss", role="admin")
    add_user(admin_conn, C, "officer_c")
    w = {}
    for tag, uid, key, h in (("a", A, KEY_A, HASH_A), ("b", B, KEY_B, HASH_B)):
        s = session("authenticated", uid)
        w[f"{tag}_att"] = do_check_in(s, uid, put_object(s, "checkin-selfies", uid))
        w[f"{tag}_start"] = s.one(START_WORK)
        w[f"{tag}_visit"] = visit(s, uid, key, h, shop=f"Shop {tag}",
                                  audio=put_object(s, "visit-audio", uid, "webm"))
        w[f"{tag}_pings"] = pings(s)
        if tag == "b":  # B tries to reuse A's client_key before finishing
            w["conflict"] = s.err(RECORD_VISIT, (KEY_A, "S", "K", "A", "e", "c" * 64, 12.9, 77.5, "order",
                                                 "n", None, None, None, photos(s, uid)))
        w[f"{tag}_report"] = s.one("select public.finish_work()")
    return w


# ---- migrations ---------------------------------------------------------------------------

def test_all_migrations_apply_in_order(admin_conn):
    names = ["schema", "rls", "storage", "checkin", "record_visit", "pings", "daily_report", "employee_view", "reports", "analytics", "sales_summary", "retention", "fx1", "tracker"]
    assert [m.name for m in MIGRATIONS] == [f"{i:03d}_{n}.sql" for i, n in enumerate(names, 1)]
    assert admin_conn.execute("select to_regclass('public.employee_today_v')").fetchone()[0]


# Known defects (real Postgres): 001 and 002 are not re-runnable. strict xfail: flips to a failure
# the moment they are fixed, so this marker must then be removed.
NOT_RERUNNABLE = {
    "001_schema.sql": 'type "user_role" already exists (create type has no AST-visible re-runnable form; blocked by tests/test_schema_sql.py::test_enums_created and test_schema_edge.py enum tests)',
    "002_rls.sql": 'function "ist_today" already exists with same argument types (blocked by tests/sql/test_002_rls_edge.py::test_no_create_or_replace_of_001_definer_functions and ::test_no_rls_disabled_or_policy_dropped)',
}


def _reapply_params():
    return [pytest.param(m, id=m.name, marks=pytest.mark.xfail(strict=True, reason=NOT_RERUNNABLE[m.name]))
            if m.name in NOT_RERUNNABLE else pytest.param(m, id=m.name) for m in MIGRATIONS]


@pytest.mark.parametrize("migration", _reapply_params())
def test_each_migration_reapplies(migration):
    """Apply the whole chain, then apply this file a second time: it must be re-runnable."""
    conn = make_db("fa_test_reapply")
    try:
        apply_sql(conn, migration)
    finally:
        conn.close()


# ---- profile trigger ----------------------------------------------------------------------

def test_profile_role_only_from_app_metadata(admin_conn, world):
    rows = dict(admin_conn.execute("select id::text, role::text from public.profiles").fetchall())
    assert rows[A] == "officer" and rows[ADMIN] == "admin"
    uid = str(uuid.uuid4())
    add_user(admin_conn, uid, "sneaky", meta_role="admin")  # user-controlled metadata only
    role = admin_conn.execute("select role::text from public.profiles where id = %s", (uid,)).fetchone()[0]
    assert role == "officer"


def test_profile_trigger_rejects_bad_input(admin_conn):
    with pytest.raises(psycopg.Error):
        add_user(admin_conn, str(uuid.uuid4()), "badrole", role="superuser")
    with pytest.raises(psycopg.Error):
        admin_conn.execute("insert into auth.users (id, raw_user_meta_data, raw_app_meta_data)"
                           " values (gen_random_uuid(), '{}', '{}')")


# ---- RLS isolation ------------------------------------------------------------------------

@pytest.mark.parametrize("table", ["attendance", "visits", "photos", "location_pings", "daily_reports"])
def test_officer_cannot_see_other_officer(world, session, table):
    a, b = session("authenticated", A), session("authenticated", B)
    assert a.one(f"select count(*) from public.{table} where officer_id = %s", (B,)) == 0
    own = a.one(f"select count(*) from public.{table} where officer_id = %s", (A,))
    assert own > 0 and a.one(f"select count(*) from public.{table}") == own
    assert b.one(f"select count(*) from public.{table} where officer_id = %s", (A,)) == 0


def test_officer_cannot_see_other_shop_profile_or_storage(world, session):
    a = session("authenticated", A)
    assert a.one("select count(*) from public.shops") == 1
    assert a.one("select count(*) from public.profiles") == 1
    assert a.one("select count(*) from storage.objects where name not like %s", (A + "/%",)) == 0


def test_officer_cannot_write_directly(world, session):
    a = session("authenticated", A)
    for sql in ("update public.attendance set beat = 'x'", "delete from public.visits",
                "insert into public.location_pings (officer_id, lat, lng) values (gen_random_uuid(), 1, 1)",
                "update public.profiles set role = 'admin'"):
        assert a.err(sql).sqlstate == "42501", sql
    # storage: no update/delete policy -> zero rows touched; insert into another folder is denied
    assert a.conn.execute("delete from storage.objects").rowcount == 0
    assert a.err("insert into storage.objects (bucket_id, name) values ('visit-photos', %s)",
                 (f"{B}/{ist_day()}/{uuid.uuid4()}.jpg",)).sqlstate == "42501"


def test_admin_sees_everything(world, session):
    s = session("authenticated", ADMIN)
    assert s.one("select count(distinct officer_id) from public.attendance") == 2
    assert s.one("select count(*) from public.shops") == 2
    assert s.one("select public.is_admin()") is True
    assert s.one("select count(*) from storage.objects") >= 6


def test_anon_selects_nothing_and_executes_nothing(world, admin_conn, session):
    anon = session("anon")
    for t in ("profiles", "shops", "attendance", "visits", "photos", "location_pings",
              "daily_reports", "officer_last_location", "visits_v", "employee_today_v"):
        assert anon.err(f"select 1 from public.{t}").sqlstate == "42501", t
    assert anon.one("select count(*) from storage.objects") == 0  # RLS, no anon policy
    leaks = [r[0] for r in admin_conn.execute(
        "select p.oid::regprocedure::text from pg_proc p join pg_namespace n on n.oid = p.pronamespace"
        " where n.nspname = 'public' and has_function_privilege('anon', p.oid, 'execute')"
        " and not exists (select 1 from pg_depend d where d.objid = p.oid and d.deptype = 'e')").fetchall()]  # skip extension (citext) functions
    # 014: the device-token endpoints are deliberately callable by anon
    assert sorted(leaks) == ["claim_tracker(uuid,text,text)", "tracker_add_pings(text,jsonb)", "tracker_status(text)"]
    assert anon.err("select public.ist_today()").sqlstate == "42501"
    assert anon.err("select public.finish_work()").sqlstate == "42501"
    assert anon.err("select public.add_pings('[]')").sqlstate == "42501"


def test_internal_functions_not_executable_by_authenticated(world, session):
    adm = session("authenticated", ADMIN)
    a = session("authenticated", A)
    assert adm.err("select public.build_daily_report(%s, current_date, 'finish')", (A,)).sqlstate == "42501"
    assert a.err("select public.build_daily_report(%s, current_date, 'finish')", (A,)).sqlstate == "42501"
    assert a.err("select public._insert_pings(%s, '[]', 'web', null)", (A,)).sqlstate == "42501"
    assert a.err("select public.handle_new_user()").sqlstate == "42501"


# ---- happy path ---------------------------------------------------------------------------

def test_happy_path(world, admin_conn):
    assert world["a_start"] is not None
    v = world["a_visit"]
    assert v["duplicate"] is False and v["seen_before"] is None
    assert world["a_pings"] == {"accepted": 2, "rejected": 0, "tracking": True}
    rep = world["a_report"]
    assert rep["sent_via"] == "finish" and rep["officer_id"] == A
    s = rep["summary"]
    assert (s["visits"], s["orders"], float(s["order_value"])) == (1, 1, 1500.0)
    assert s["beat"] == "Beat 1" and s["work_ended_at"] and len(s["visit_list"]) == 1
    n = admin_conn.execute("select count(*) from public.photos where officer_id = %s", (A,)).fetchone()[0]
    assert n == 4  # selfie + 3 visit photos
    n = admin_conn.execute("select count(*) from public.location_pings where officer_id = %s", (A,)).fetchone()[0]
    assert n == 3  # start_work ping + 2


def test_finish_repeatable(world, session):
    a = session("authenticated", A)
    assert a.one("select public.finish_work()")["id"] == world["a_report"]["id"]
    assert a.one("select count(*) from public.daily_reports") == 1


# ---- error keys ---------------------------------------------------------------------------

def test_error_key_client_key_conflict(world):
    assert msg(world["conflict"]) == "client_key_conflict"


def test_error_keys_check_in(world, session):
    c = session("authenticated", C)

    def call(s=c, beat="Beat", jw=False, acc=20, lat=12.97, lng=77.59, t=None, path=None, uid=C):
        path = path or f"checkin-selfies/{uid}/{ist_day()}/{uuid.uuid4()}.jpg"
        return s.err(CHECK_IN, (beat, "D", jw, None, None, lat, lng, acc, t or now(), path))
    assert msg(call(beat="  ")) == "bad_input"
    assert msg(call(jw=True)) == "bad_input"
    assert msg(call(acc=500)) == "bad_input"
    assert msg(call(lat=0.0, lng=0.0)) == "bad_input"
    assert msg(call(t=now() - timedelta(hours=1))) == "bad_input"
    assert msg(call(path=f"checkin-selfies/{A}/{ist_day()}/{uuid.uuid4()}.jpg")) == "bad_path"
    assert msg(call()) == "missing_object"
    assert msg(call(s=session("authenticated", ADMIN), uid=ADMIN)) == "not_officer"
    a = session("authenticated", A)
    assert msg(call(s=a, uid=A, path=put_object(a, "checkin-selfies", A))) == "already_checked_in"


def test_error_keys_state_machine(world, session):
    c = session("authenticated", C)
    empty = Jsonb([])
    assert msg(c.err("select public.start_work(12.97::float8, 77.59::float8, 20::real, now())")) == "not_checked_in"
    args = (str(uuid.uuid4()), "S", "K", "A", "e", "d" * 64, 12.9, 77.5, "order", "n", None, None, None, empty)
    assert msg(c.err(RECORD_VISIT, args)) == "not_started"
    assert msg(c.err("select public.finish_work()")) == "not_started"
    a = session("authenticated", A)
    assert msg(a.err("select public.start_work(12.97::float8, 77.59::float8, 20::real, now())")) == "day_finished"
    assert msg(a.err(RECORD_VISIT, args)) == "day_finished"


def test_error_keys_record_visit_inputs(session, admin_conn):
    uid = str(uuid.uuid4())
    add_user(admin_conn, uid, "officer_d")
    d = session("authenticated", uid)
    do_check_in(d, uid, put_object(d, "checkin-selfies", uid))
    d.one(START_WORK)

    def rv(h="e" * 64, pj=None, notes="n", audio=None):
        return d.err(RECORD_VISIT, (str(uuid.uuid4()), "S", "K", "A", "e", h, 12.9, 77.5, "order",
                                    notes, None, None, audio, pj if pj is not None else photos(d, uid)))
    assert msg(rv(h="zz")) == "bad_input"
    assert msg(rv(notes="   ")) == "bad_input"
    assert msg(rv(pj=Jsonb([]))) == "bad_photos"
    two = photos(d, uid)
    two.obj.pop()
    assert msg(rv(pj=two)) == "bad_photos"
    ghost = photos(d, uid)
    ghost.obj[0]["path"] = f"visit-photos/{uid}/{ist_day()}/{uuid.uuid4()}.jpg"  # no storage row
    assert msg(rv(pj=ghost)) == "bad_photos"
    assert msg(rv(audio=f"visit-audio/{uid}/{ist_day()}/{uuid.uuid4()}.webm")) == "bad_photos"
    # one storage object may back only one photo (photos_path_uq -> bad_photos)
    shared = photos(d, uid)
    visit(d, uid, str(uuid.uuid4()), "e" * 64, pj=shared)
    assert msg(rv(h="f" * 64, pj=shared)) == "bad_photos"


def test_error_keys_admin_rpc(world, session):
    assert msg(session("authenticated", A).err("select public.set_officer_active(%s, false)", (B,))) == "not_admin"
    adm = session("authenticated", ADMIN)
    assert msg(adm.err("select public.set_officer_active(%s, false)", (str(uuid.uuid4()),))) == "not_found"
    assert msg(adm.err("select public.set_officer_active(%s, false)", (ADMIN,))) == "not_found"
    adm.conn.execute("select public.set_officer_active(%s, false)", (C,))
    c = session("authenticated", C)
    assert c.one("select count(*) from public.profiles") == 0  # deactivated: own row hidden
    assert msg(c.err("select public.add_pings('[]')")) == "not_officer"
    adm.conn.execute("select public.set_officer_active(%s, true)", (C,))


def test_add_pings_rejections(world, session, admin_conn):
    uid = str(uuid.uuid4())
    add_user(admin_conn, uid, "officer_e")
    e = session("authenticated", uid)
    assert e.one("select public.add_pings('[]')") == {"accepted": 0, "rejected": 0, "tracking": False}
    do_check_in(e, uid, put_object(e, "checkin-selfies", uid))
    e.one(START_WORK)
    bad = Jsonb([
        {"lat": 28.6, "lng": 77.2, "acc": 10, "t": (now() + timedelta(seconds=40)).isoformat()},  # teleport
        {"lat": 12.97, "lng": 77.59, "acc": 900, "t": (now() + timedelta(seconds=1)).isoformat()},
        {"nonsense": 1}])
    # first (teleport) is checked against the start_work ping at 12.97,77.59 -> rejected
    assert e.one("select public.add_pings(%s::jsonb)", (bad,)) == {"accepted": 0, "rejected": 3, "tracking": True}
    assert msg(e.err("select public.add_pings(%s::jsonb)", (Jsonb([{}] * 61),))) == "bad_input"


# ---- employee_today_v ---------------------------------------------------------------------

def test_employee_today_v(world, session):
    a = session("authenticated", A)
    rows = a.q("select id::text, status, visits_today, orders_today, selfie_path from public.employee_today_v")
    assert len(rows) == 1 and rows[0][0] == A
    assert tuple(rows[0][1:4]) == ("finished", 1, 1) and rows[0][4].startswith(f"checkin-selfies/{A}/")
    adm = session("authenticated", ADMIN)
    statuses = dict(adm.q("select id::text, status from public.employee_today_v"))
    assert {A, B, C} <= set(statuses) and ADMIN not in statuses
    assert statuses[C] == "not_checked_in"
