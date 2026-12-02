import re

from pglast import ast

from tests.sql.sqlutil import MIGRATIONS, functions, grants, parse_file

SQL = (MIGRATIONS / "012_retention.sql").read_text(encoding="utf-8")
STMTS = parse_file("012_retention.sql")
FUNCS = {f.funcname[-1].sval: f for f in functions(STMTS)}
FLAT = re.sub(r"\s+", " ", SQL)
F = FUNCS["purge_old_pings"]
BODY = next(re.sub(r"\s+", " ", o.arg[0].sval) for o in F.options if o.defname == "as")


def test_parses_in_transaction():
    assert set(FUNCS) == {"purge_old_pings"}
    assert isinstance(STMTS[0], ast.TransactionStmt)
    assert isinstance(STMTS[-1], ast.TransactionStmt)


def test_definer_search_path_rerunnable_no_dynamic_sql():
    assert {o.defname: o for o in F.options}["security"].arg.boolval is True
    assert "set search_path = ''" in SQL
    assert "drop function if exists public.purge_old_pings();" in SQL
    assert not re.search(r"\bexecute\s+(format|'|\w+\s*\|\|)", BODY.lower())


def test_deletes_only_old_pings_and_touches_no_other_table():
    assert "delete from public.location_pings p where p.recorded_at < pg_catalog.now() - interval '30 days'" in BODY
    assert len(re.findall(r"\bpublic\.\w+", BODY)) == 1
    assert not re.search(r"\b(insert|update|truncate)\b", BODY.lower())


def test_not_executable_by_any_api_role():
    assert ("revoke execute on function public.purge_old_pings() "
            "from public, anon, authenticated, service_role;") in FLAT
    assert len(grants(STMTS)) == 1
    assert not re.search(r"^grant ", SQL, re.M)


def test_cron_guarded_idempotent_and_scheduled():
    assert "create extension if not exists pg_cron; exception when others then raise notice" in FLAT
    assert "from pg_catalog.pg_extension where extname = 'pg_cron'" in FLAT
    assert "cron.unschedule(j.jobid) from cron.job j where j.jobname = 'fa-ping-retention'" in FLAT
    assert "cron.schedule('fa-ping-retention', '15 20 * * *', 'select public.purge_old_pings()')" in FLAT
    assert FLAT.index("cron.unschedule") < FLAT.index("cron.schedule(")
