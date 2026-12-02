import re

from pglast import ast

from tests.sql.sqlutil import MIGRATIONS, functions, grants, parse_file

SQL = (MIGRATIONS / "006_pings.sql").read_text(encoding="utf-8")
STMTS = parse_file("006_pings.sql")
FUNCS = {f.funcname[-1].sval: f for f in functions(STMTS)}


def body(name):
    for opt in FUNCS[name].options:
        if opt.defname == "as":
            return opt.arg[0].sval
    raise AssertionError(name)


def flat(s):
    return re.sub(r"\s+", " ", s)


def test_parses_and_functions():
    assert set(FUNCS) == {"_insert_pings", "add_pings"}
    assert isinstance(STMTS[0], ast.TransactionStmt)
    assert isinstance(STMTS[-1], ast.TransactionStmt)


def test_security_definer_search_path_no_dynamic_sql():
    for n in FUNCS:
        d = {o.defname: o for o in FUNCS[n].options}
        assert d["security"].arg.boolval is True
    assert SQL.count("set search_path = ''") == 2
    assert not re.search(r"\bexecute\s+(format|'|\w+\s*\|\|)", flat(body("_insert_pings")).lower())


def test_grants():
    assert "revoke execute on function public._insert_pings(uuid, jsonb, text, uuid) from public, anon, authenticated;" in SQL
    assert "revoke execute on function public.add_pings(jsonb) from public, anon;" in SQL
    assert "grant execute on function public.add_pings(jsonb) to authenticated;" in flat(SQL)
    assert len(grants(STMTS)) == 3
    assert not re.search(r"^grant .*_insert_pings", SQL, re.M)
    assert not re.search(r"^grant .* to (anon|public)\b", SQL, re.M)


def test_rerunnable():
    assert SQL.count("drop function if exists") == 2


def test_add_pings_signature_and_identity():
    f = FUNCS["add_pings"]
    assert [p.name for p in f.parameters] == ["p_points"]
    b = flat(body("add_pings"))
    assert "public.is_active_officer()" in b
    assert "public._insert_pings(auth.uid(), p_points, 'web', null)" in b
    assert "message = 'not_officer'" in b


def test_error_keys():
    assert "message = 'bad_input'" in body("_insert_pings")
    assert SQL.count("errcode = 'P0001'") == SQL.count("raise exception using")


def test_array_and_size_validation():
    b = flat(body("_insert_pings"))
    assert "jsonb_typeof(p_points) <> 'array'" in b
    assert "jsonb_array_length(p_points) > 60" in b


def test_not_working_shortcut():
    b = flat(body("_insert_pings"))
    assert "'accepted', 0, 'rejected', v_n, 'tracking', false" in b
    assert "v_start is null" in b
    assert "work_ended_at" in b and "work_started_at" in b


def test_thresholds():
    b = flat(body("_insert_pings"))
    for frag in (
        "between -90 and 90", "between -180 and 180",
        "abs(v_lat[v_i]) < 0.01 and abs(v_lng[v_i]) < 0.01",
        "v_acc[v_i] >= 0.01 and v_acc[v_i] <= 200",
        "<= now() + interval '60 seconds'", ">= now() - interval '12 hours'",
        ">= v_start", "<= v_end",
        "interval '25 seconds'", "150000.0 / 3600.0", "public.haversine_m(",
    ):
        assert frag in b, frag


def test_sorted_by_t_and_conflict():
    b = flat(body("_insert_pings"))
    assert "order by v_t[g]" in b
    assert "on conflict do nothing" in b
    assert "'web'" not in b  # source comes from the parameter
    assert "p.source = p_source" in b


def test_result_shape():
    b = flat(body("_insert_pings"))
    assert "'accepted', v_accepted, 'rejected', v_rejected, 'tracking', v_end is null" in b


def test_point_keys():
    b = flat(body("_insert_pings"))
    for k in ("lat", "lng", "acc", "t"):
        assert f"v_el -> '{k}'" in b
    assert "'accuracy'" not in b


def test_plpgsql_bodies_parse():
    import pglast
    parts = ["create function" + x for x in SQL.split("create function")[1:]]
    assert len(parts) == 2
    for p in parts:
        p = p.split("commit;")[0]
        assert pglast.parse_plpgsql(p.rsplit("revoke execute", 1)[0])


def test_lock_accuracy_and_null_checks():
    import re as _re
    b = flat(body("_insert_pings"))
    assert "pg_catalog.pg_advisory_xact_lock( pg_catalog.hashtextextended('pings:'" in b
    assert b.index("pg_advisory_xact_lock") < b.index("from public.location_pings")
    assert "pg_catalog.extract" not in b and "extract(epoch from" in b
    assert "v_acc[v_i]::real" in b
    assert not _re.search(r"jsonb_typeof\([^)]*\) <> ", b.replace("jsonb_typeof(p_points) <> 'array'", ""))
