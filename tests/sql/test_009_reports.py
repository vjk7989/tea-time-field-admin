import re

from pglast import ast

from tests.sql.sqlutil import MIGRATIONS, functions, grants, parse_file

SQL = (MIGRATIONS / "009_reports.sql").read_text(encoding="utf-8")
STMTS = parse_file("009_reports.sql")
FUNCS = {f.funcname[-1].sval: f for f in functions(STMTS)}
FLAT = re.sub(r"\s+", " ", SQL)


def body(name):
    for opt in FUNCS[name].options:
        if opt.defname == "as":
            return re.sub(r"\s+", " ", opt.arg[0].sval)
    raise AssertionError(name)


def test_parses_in_transaction():
    assert set(FUNCS) == {"reports_for_day", "mark_report_read", "auto_reports"}
    assert isinstance(STMTS[0], ast.TransactionStmt)
    assert isinstance(STMTS[-1], ast.TransactionStmt)


def test_definer_search_path_no_dynamic_sql():
    for n, f in FUNCS.items():
        assert {o.defname: o for o in f.options}["security"].arg.boolval is True
        assert not re.search(r"\bexecute\s+(format|'|\w+\s*\|\|)", body(n).lower())
    assert SQL.count("set search_path = ''") == 3


def test_rerunnable():
    assert SQL.count("drop function if exists") == 3


def test_admin_only_p0001_keys():
    for n in ("reports_for_day", "mark_report_read"):
        assert "if not public.is_admin() then raise exception using errcode = 'P0001', message = 'not_admin'" in body(n)
    assert "message = 'not_found'" in body("mark_report_read")
    assert "read_at = coalesce(read_at, pg_catalog.now())" in body("mark_report_read")


def test_status_values():
    b = body("reports_for_day")
    for s in ("auto_sent", "sent", "not_checked_in", "working", "checked_in"):
        assert f"then '{s}'" in b or f"else '{s}'" in b
    assert "p.role = 'officer' and p.active" in b


def test_auto_reports_logic():
    b = body("auto_reports")
    assert "a.work_date = public.ist_today()" in b
    assert "a.work_started_at is not null" in b
    assert "for update" in b
    assert "work_ended_at = coalesce(work_ended_at, pg_catalog.now())" in b
    assert "public.build_daily_report(v_att.officer_id, v_att.work_date, 'auto')" in b
    assert "exception when others" in b


def test_grants():
    assert "revoke execute on function public.auto_reports() from public, anon, authenticated, service_role;" in FLAT
    assert not re.search(r"^grant .*auto_reports", SQL, re.M)
    for fn in ("reports_for_day(date)", "mark_report_read(uuid)"):
        assert f"revoke execute on function public.{fn} from public, anon;" in FLAT
        assert f"grant execute on function public.{fn} to authenticated;" in FLAT
    assert len(grants(STMTS)) == 5
    assert not re.search(r"^grant .* to (anon|public)\b", SQL, re.M)


def test_cron_guarded_and_idempotent():
    assert "from pg_catalog.pg_extension where extname = 'pg_cron'" in FLAT
    assert "cron.unschedule(j.jobid) from cron.job j where j.jobname = 'fa-auto-reports'" in FLAT
    assert "cron.schedule('fa-auto-reports', '30 15 * * *', 'select public.auto_reports()')" in FLAT
    assert FLAT.index("cron.unschedule") < FLAT.index("cron.schedule(")


def test_pg_cron_create_guarded_before_schedule():
    g = "begin create extension if not exists pg_cron; exception when others then raise notice 'pg_cron unavailable: %', sqlerrm; end"
    assert g in FLAT
    assert FLAT.index(g) < FLAT.index("cron.unschedule")
