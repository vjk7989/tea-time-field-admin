import re

from pglast import ast

from tests.sql.sqlutil import MIGRATIONS, functions, grants, parse_file

SQL = (MIGRATIONS / "007_daily_report.sql").read_text(encoding="utf-8")
STMTS = parse_file("007_daily_report.sql")
FUNCS = {f.funcname[-1].sval: f for f in functions(STMTS)}


def flat(s):
    return re.sub(r"\s+", " ", s)


def body(name):
    for opt in FUNCS[name].options:
        if opt.defname == "as":
            return flat(opt.arg[0].sval)
    raise AssertionError(name)


def test_parses():
    assert set(FUNCS) == {"build_daily_report", "finish_work"}
    assert isinstance(STMTS[0], ast.TransactionStmt)
    assert isinstance(STMTS[-1], ast.TransactionStmt)


def test_definer_search_path_no_dynamic_sql():
    for n, f in FUNCS.items():
        d = {o.defname: o for o in f.options}
        assert d["security"].arg.boolval is True
        assert not re.search(r"\bexecute\s+(format|'|\w+\s*\|\|)", body(n).lower())
    assert SQL.count("set search_path = ''") == 2


def test_grants_builder_not_executable_by_api_roles():
    assert ("revoke execute on function public.build_daily_report(uuid, date, public.report_via) "
            "from public, anon, authenticated, service_role;") in SQL
    assert not re.search(r"^grant .*build_daily_report", SQL, re.M)
    assert "revoke execute on function public.finish_work() from public, anon;" in SQL
    assert "grant execute on function public.finish_work() to authenticated;" in flat(SQL)
    assert len(grants(STMTS)) == 3
    assert not re.search(r"^grant .* to (anon|public)\b", SQL, re.M)


def test_rerunnable():
    assert SQL.count("drop function if exists") == 2


def test_summary_keys_exact():
    b = body("build_daily_report")
    m = re.search(r"v_sum := pg_catalog\.jsonb_build_object\((.*?)\); insert", b)
    assert re.findall(r"'(\w+)',", m.group(1)) == [
        "beat", "distributor_name", "joint_working", "joint_role", "joint_name",
        "checked_in_at", "work_started_at", "work_ended_at", "visits", "orders",
        "order_value", "km", "first_visit_at", "last_visit_at", "visit_list"]
    vl = re.search(r"jsonb_agg\(pg_catalog\.jsonb_build_object\((.*?)\) order by", b).group(1)
    assert re.findall(r"'(\w+)',", vl) == ["at", "shop_name", "shopkeeper_name", "outcome", "order_value"]


def test_zero_day_defaults():
    b = body("build_daily_report")
    assert "coalesce(pg_catalog.round(pg_catalog.sum(s.d)::numeric / 1000.0, 1), 0)" in b
    assert "'[]'::jsonb" in b
    assert "pg_catalog.count(*)::int" in b
    assert "pg_catalog.min(v.created_at)" in b and "pg_catalog.max(v.created_at)" in b


def test_km_rule():
    b = body("build_daily_report")
    assert "p.accuracy_m <= 100" in b
    assert "<= interval '300 seconds'" in b
    assert "public.haversine_m(" in b
    assert "p.source" not in b  # pings from any source
    assert "p.officer_id = p_officer" in b
    assert "order by p.recorded_at, p.id" in b


def test_idempotent_insert():
    b = body("build_daily_report")
    assert "on conflict (officer_id, work_date) do nothing" in b
    assert "select r.* into v_row from public.daily_reports r" in b


def test_finish_work_contract():
    assert not FUNCS["finish_work"].parameters
    b = body("finish_work")
    assert "auth.uid()" in b and "public.is_active_officer()" in b
    assert "message = 'not_officer'" in b and "message = 'not_started'" in b
    assert "message = 'day_finished'" in b
    assert "work_ended_at = coalesce(work_ended_at, pg_catalog.now())" in b
    assert "public.build_daily_report(v_uid, v_att.work_date, 'finish')" in b
    assert "public.ist_today()" in b
    assert " for update" in b
    assert b.index("return v_rep") < b.index("update public.attendance")
