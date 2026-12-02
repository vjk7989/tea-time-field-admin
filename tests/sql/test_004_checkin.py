import re

from pglast import ast

from tests.sql.sqlutil import MIGRATIONS, functions, grants, parse_file

SQL = (MIGRATIONS / "004_checkin.sql").read_text(encoding="utf-8")
STMTS = parse_file("004_checkin.sql")
FUNCS = {f.funcname[-1].sval: f for f in functions(STMTS)}


def body(name):
    for opt in FUNCS[name].options:
        if opt.defname == "as":
            return opt.arg[0].sval
    raise AssertionError(name)


def flat(s):
    return re.sub(r"\s+", " ", s)


def test_parses_and_functions():
    assert set(FUNCS) == {"haversine_m", "check_in", "start_work"}
    assert isinstance(STMTS[0], ast.TransactionStmt)
    assert isinstance(STMTS[-1], ast.TransactionStmt)


def test_security_definer_search_path():
    for n in ("check_in", "start_work"):
        d = {o.defname: o for o in FUNCS[n].options}
        assert d["security"].arg.boolval is True
    assert SQL.count("set search_path = ''") == 3


def test_grants_per_function():
    for sig in ("haversine_m", "check_in", "start_work"):
        assert re.search(rf"revoke execute on function public\.{sig}\([^)]*\) from public, anon;", SQL)
        assert re.search(rf"grant\s+execute on function public\.{sig}\([^)]*\) to authenticated;", SQL)
    assert len(grants(STMTS)) == 6
    assert not re.search(r"^grant .* to (anon|public)\b", SQL, re.M)


def test_rerunnable():
    assert SQL.count("drop function if exists") == 3
    assert SQL.count("add column if not exists") == 2
    assert "create unique index if not exists" in SQL


def test_haversine_immutable_and_signature():
    f = FUNCS["haversine_m"]
    assert len(f.parameters) == 4
    opts = {o.defname: o for o in f.options}
    assert opts["volatility"].arg.sval == "immutable"
    assert opts["strict"].arg.boolval is True


def test_table_prep():
    t = flat(SQL)
    assert "alter table public.photos add column if not exists ping_distance_m real" in t
    assert "add column if not exists source text not null default 'web'" in t
    assert "check (source in ('web', 'app'))" in t


def test_unique_index_columns():
    idx = next(s for s in STMTS if isinstance(s, ast.IndexStmt))
    assert idx.unique and idx.relation.relname == "location_pings"
    assert [p.name for p in idx.indexParams] == ["officer_id", "source", "recorded_at"]


def test_error_keys():
    ci = body("check_in")
    for k in ("not_officer", "bad_input", "bad_path", "missing_object", "already_checked_in"):
        assert f"message = '{k}'" in ci
    sw = body("start_work")
    for k in ("not_officer", "bad_input", "not_checked_in", "day_finished"):
        assert f"message = '{k}'" in sw
    assert SQL.count("errcode = 'P0001'") == SQL.count("raise exception using")


def test_check_in_signature_no_work_date():
    names = [p.name for p in FUNCS["check_in"].parameters]
    assert names == ["p_beat", "p_distributor", "p_joint_working", "p_joint_role", "p_joint_name",
                     "p_lat", "p_lng", "p_accuracy", "p_taken_at", "p_selfie_path"]
    assert "public.ist_today()" in body("check_in")


def test_start_work_signature_no_work_date():
    names = [p.name for p in FUNCS["start_work"].parameters]
    assert names == ["p_lat", "p_lng", "p_accuracy", "p_fix_at"]


def test_check_in_path_regex_anchored_with_uid():
    b = flat(body("check_in"))
    assert "'^checkin-selfies/' || v_uid::text" in b
    assert "pg_catalog.to_char(public.ist_today(), 'YYYY-MM-DD')" in b
    assert "o.created_at >= now() - interval '10 minutes'" in b
    assert "v_uid uuid := auth.uid()" in b
    assert r"[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.jpg$')" in b
    assert "storage.objects" in b and "o.bucket_id = 'checkin-selfies'" in b


def test_check_in_validation_rules():
    b = flat(body("check_in"))
    assert "public.is_active_officer()" in b
    assert r"regexp_replace(p_beat, '^\s+|\s+$', '', 'g')" in b
    assert "between 1 and 80" in b and "between 1 and 60" in b
    assert "p_lat not between -90 and 90" in b and "p_lng not between -180 and 180" in b
    assert "abs(p_lat) < 0.01 and abs(p_lng) < 0.01" in b
    assert "p_accuracy <= 0 or p_accuracy > 100" in b
    assert "interval '10 minutes'" in b and "interval '60 seconds'" in b
    assert "v_jrole := null; v_jname := null;" in b
    assert "'checkin_selfie'" in b and "unique_violation" in b


def test_start_work_fix_rules():
    b = flat(body("start_work"))
    assert "p_accuracy <= 0 or p_accuracy > 100" in b
    assert "now() - interval '120 seconds'" in b and "now() + interval '60 seconds'" in b
    assert "p_lat not between -90 and 90" in b and "p_lng not between -180 and 180" in b
    assert "abs(p_lat) < 0.01 and abs(p_lng) < 0.01" in b
    assert "set work_started_at = now()" in b
    assert "returning work_started_at into v_started" in b
    assert b.index("work_ended_at is not null") < b.index("work_started_at is not null") < b.index("bad_input")
    assert "'web'" in b and "on conflict do nothing" in b
    assert "work_ended_at is not null" in b
    assert "public.ist_today()" in b
