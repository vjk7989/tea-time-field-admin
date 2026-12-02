import re

from pglast import ast

from tests.sql.sqlutil import MIGRATIONS, functions, grants, parse_file

SQL = (MIGRATIONS / "011_sales_summary.sql").read_text(encoding="utf-8")
STMTS = parse_file("011_sales_summary.sql")
FUNCS = {f.funcname[-1].sval: f for f in functions(STMTS)}
FLAT = re.sub(r"\s+", " ", SQL)
F = FUNCS["sales_summary"]
BODY = next(re.sub(r"\s+", " ", o.arg[0].sval) for o in F.options if o.defname == "as")
SIG = "public.sales_summary(date, date, uuid)"


def test_parses_in_transaction():
    assert set(FUNCS) == {"sales_summary"}
    assert isinstance(STMTS[0], ast.TransactionStmt)
    assert isinstance(STMTS[-1], ast.TransactionStmt)


def test_invoker_search_path_rerunnable_no_dynamic_sql():
    d = {o.defname: o for o in F.options}
    assert d["security"].arg.boolval is False  # spec: security invoker
    assert "set search_path = ''" in SQL
    assert f"drop function if exists {SIG};" in SQL
    assert [p.name for p in F.parameters] == ["p_from", "p_to", "p_officer"]
    assert "p_officer uuid default null" in FLAT
    assert not re.search(r"\bexecute\s+(format|'|\w+\s*\|\|)", BODY.lower())
    assert "ilike" not in BODY.lower()  # name matching is done in the app, ids only here


def test_admin_first_then_bad_input_rules():
    assert BODY.index("not_admin") < BODY.index("bad_input")
    assert "if not public.is_admin() then raise exception using errcode = 'P0001', message = 'not_admin'" in BODY
    for cond in ("p_from is null or p_to is null", "p_from > p_to", "p_to > public.ist_today()",
                 "p_from < date '2020-01-01'", "p_to - p_from + 1 > 731"):
        assert cond in BODY
    assert "errcode = 'P0001', message = 'bad_input'" in BODY


def test_ist_window_and_officer_only():
    assert "at time zone 'Asia/Kolkata'" in BODY
    assert "current_date" not in SQL.lower()
    assert "p.role = 'officer'" in BODY


def test_result_keys_and_per_officer_only_without_officer():
    for k in ("from", "to", "visits", "orders", "order_value", "conversion", "new_shops"):
        assert f"'{k}'" in BODY
    assert "if p_officer is null then" in BODY
    assert BODY.index("if p_officer is null then") < BODY.index("'per_officer'")
    assert "(p.active or v.id is not null)" in BODY


def test_grants():
    assert f"revoke execute on function {SIG} from public, anon;" in FLAT
    assert f"grant execute on function {SIG} to authenticated;" in FLAT
    assert len(grants(STMTS)) == 2
    assert not re.search(r"^grant .* to (anon|public)\b", SQL, re.M)
