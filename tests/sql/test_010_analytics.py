import re

from pglast import ast

from tests.sql.sqlutil import MIGRATIONS, functions, grants, parse_file

SQL = (MIGRATIONS / "010_analytics.sql").read_text(encoding="utf-8")
STMTS = parse_file("010_analytics.sql")
FUNCS = {f.funcname[-1].sval: f for f in functions(STMTS)}
FLAT = re.sub(r"\s+", " ", SQL)
BODY = next(re.sub(r"\s+", " ", o.arg[0].sval) for o in FUNCS["analytics"].options if o.defname == "as")


def test_parses_in_transaction():
    assert set(FUNCS) == {"analytics"}
    assert isinstance(STMTS[0], ast.TransactionStmt)
    assert isinstance(STMTS[-1], ast.TransactionStmt)


def test_definer_search_path_rerunnable_no_dynamic_sql():
    d = {o.defname: o for o in FUNCS["analytics"].options}
    assert d["security"].arg.boolval is True
    assert SQL.count("set search_path = ''") == 1
    assert "drop function if exists public.analytics(int);" in SQL
    assert not re.search(r"\bexecute\s+(format|'|\w+\s*\|\|)", BODY.lower())


def test_admin_only_and_bad_input():
    assert BODY.index("not_admin") < BODY.index("bad_input")
    assert "if not public.is_admin() then raise exception using errcode = 'P0001', message = 'not_admin'" in BODY
    assert "p_days is null or p_days not in (7, 30, 90)" in BODY
    assert "errcode = 'P0001', message = 'bad_input'" in BODY


def test_ist_window():
    assert "v_to := public.ist_today();" in BODY
    assert "at time zone 'Asia/Kolkata'" in BODY
    assert "current_date" not in SQL.lower()


def test_result_keys_and_zero_fill():
    for k in ("per_officer", "daily", "new_shops"):
        assert f"'{k}'" in BODY
    assert "pg_catalog.generate_series(v_from, v_to, interval '1 day')" in BODY


def test_grants():
    assert "revoke execute on function public.analytics(int) from public, anon;" in FLAT
    assert "grant execute on function public.analytics(int) to authenticated;" in FLAT
    assert len(grants(STMTS)) == 2
    assert not re.search(r"^grant .* to (anon|public)\b", SQL, re.M)
