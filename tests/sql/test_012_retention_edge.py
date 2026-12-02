"""Edge-case static tests for 012_retention.sql (T4.1; build-plan T4.1 and the 2. SQL contracts).

Complements test_012_retention.py (not duplicated): exact signature and options, statement order for a
safe re-run, the exact ACL set and no grant anywhere, the parsed DELETE (one table, strict '<', exactly
30 days, transaction-stable now()), a single unschedule+schedule pair (no duplicate jobs on re-run),
the cron string validity and its IST time, and the pg_cron guard being identical to 009's.
Behaviour on a real PostgreSQL lives in tests/pg/test_retention_edge_live.py.
"""
import re

import pglast
from pglast import ast

from tests.sql.sqlutil import MIGRATIONS, functions, grants, parse_file

NAME = "012_retention.sql"
JOB = "fa-ping-retention"
SQL = (MIGRATIONS / NAME).read_text(encoding="utf-8")
STMTS = parse_file(NAME)
FN = functions(STMTS)[0]
OPTS = {o.defname: o.arg for o in FN.options}
BODY = re.sub(r"\s+", " ", OPTS["as"][0].sval).lower()
DOS = [re.sub(r"\s+", " ", s.args[0].arg.sval).lower() for s in STMTS if isinstance(s, ast.DoStmt)]
LOWER = re.sub(r"\s+", " ", SQL).lower()
NO_COMMENTS = re.sub(r"--[^\n]*", "", SQL).lower()


def cron_call(fn):
    """All argument lists of cron.<fn>(...) calls in the file (comments stripped)."""
    return re.findall(rf"cron\.{fn}\s*\(((?:'[^']*'|[^)'])*)\)", NO_COMMENTS)


# ---- signature / options ------------------------------------------------------------------------

def test_signature_no_args_returns_int():
    assert FN.funcname[0].sval == "public" and FN.funcname[-1].sval == "purge_old_pings"
    assert not FN.parameters
    assert FN.returnType.names[-1].sval in ("int4", "int") and not FN.returnType.setof
    assert FN.replace is False


def test_plpgsql_definer_volatile_with_single_empty_search_path():
    assert OPTS["language"].sval == "plpgsql"
    assert OPTS["security"].boolval is True
    assert OPTS.get("volatility") is None or OPTS["volatility"].sval == "volatile"  # it deletes
    sp = [o for o in FN.options if o.defname == "set"]
    assert len(sp) == 1 and sp[0].arg.name == "search_path"
    assert [a.val.sval for a in sp[0].arg.args] == [""]


# ---- re-run safety: statement order ---------------------------------------------------------------

def test_statement_order_is_begin_drop_create_revoke_do_do_commit():
    kinds = [type(s).__name__ for s in STMTS]
    assert kinds == ["TransactionStmt", "DropStmt", "CreateFunctionStmt", "GrantStmt",
                     "DoStmt", "DoStmt", "TransactionStmt"]
    d = STMTS[1]
    assert d.missing_ok is True
    assert d.objects[0].objname[-1].sval == "purge_old_pings"
    assert not d.objects[0].objargs  # drops the zero-arg overload only


def test_acl_exact_revoke_from_all_four_roles_and_no_grant_anywhere():
    g = grants(STMTS)
    assert len(g) == 1 and not g[0].is_grant
    assert {(r.rolename or "public").lower() for r in g[0].grantees} == {"public", "anon", "authenticated",
                                                                       "service_role"}
    assert [p.priv_name for p in g[0].privileges] == ["execute"]
    assert g[0].objects[0].objname[-1].sval == "purge_old_pings" and not g[0].objects[0].objargs
    assert not re.search(r"\bgrant\b", NO_COMMENTS)  # not even inside the DO blocks
    assert "alter default privileges" not in NO_COMMENTS


# ---- the DELETE ---------------------------------------------------------------------------------

def _delete():
    m = re.search(r"(delete from .*?);", BODY)
    assert m, BODY
    return pglast.parse_sql(m.group(1))[0].stmt


def test_single_dml_statement_is_one_delete_on_location_pings():
    assert len(re.findall(r"\bdelete\b", BODY)) == 1
    assert not re.search(r"\b(insert|update|truncate|merge|alter|drop|execute|perform)\b", BODY)
    d = _delete()
    assert isinstance(d, ast.DeleteStmt)
    assert (d.relation.schemaname, d.relation.relname) == ("public", "location_pings")
    assert not d.usingClause and not getattr(d, 'returningClause', None) and d.withClause is None


def test_where_is_strict_less_than_now_minus_exactly_30_days():
    w = _delete().whereClause
    assert isinstance(w, ast.A_Expr) and [n.sval for n in w.name] == ["<"]  # strict: boundary row kept
    assert [f.sval for f in w.lexpr.fields] == ["p", "recorded_at"]
    r = w.rexpr
    assert isinstance(r, ast.A_Expr) and [n.sval for n in r.name] == ["-"]
    assert isinstance(r.lexpr, ast.FuncCall) and [n.sval for n in r.lexpr.funcname] == ["pg_catalog", "now"]
    assert isinstance(r.rexpr, ast.TypeCast) and r.rexpr.arg.val.sval == "30 days"
    assert r.rexpr.typeName.names[-1].sval == "interval"
    # transaction-stable clock, no date truncation, no session-dependent alternatives
    for bad in ("clock_timestamp", "statement_timestamp", "current_date", "localtimestamp", "date_trunc",
                "ist_today", "at time zone"):
        assert bad not in BODY, bad


def test_returns_row_count_and_no_exception_swallowing():
    assert "get diagnostics v_n = row_count" in BODY and "return v_n" in BODY
    assert "exception" not in BODY  # a failed purge must surface to cron, not be hidden


# ---- cron: idempotent, single job, valid schedule ------------------------------------------------

def test_exactly_one_unschedule_and_one_schedule_for_the_job():
    sch, uns = cron_call("schedule"), cron_call("unschedule")
    assert len(sch) == 1 and len(uns) == 1, (sch, uns)
    assert sch[0].split(",")[0].strip() == f"'{JOB}'"  # named job: re-run replaces, never duplicates
    assert "unschedule" not in DOS[0]
    job_block = DOS[1]
    assert job_block.index("cron.unschedule") < job_block.index("cron.schedule(")
    assert f"where j.jobname = '{JOB}'" in job_block
    assert "alter_job" not in NO_COMMENTS


def test_job_name_not_used_by_any_other_migration():
    others = [m for m in MIGRATIONS.glob("*.sql") if m.name != NAME]
    assert others
    for m in others:
        assert JOB not in m.read_text(encoding="utf-8"), m.name


def _schedule_args():
    return [a.strip().strip("'") for a in cron_call("schedule")[0].split(",")]


def test_cron_string_is_valid_five_field_expression():
    expr = _schedule_args()[1]
    fields = expr.split(" ")
    assert len(fields) == 5, expr
    limits = [(0, 59), (0, 23), (1, 31), (1, 12), (0, 7)]
    for f, (lo, hi) in zip(fields, limits):
        assert f == "*" or (f.isdigit() and lo <= int(f) <= hi), (f, lo, hi)
    assert fields[2:] == ["*", "*", "*"]  # daily


def test_cron_runs_at_20_15_utc_which_is_01_45_ist():
    minute, hour = (int(x) for x in _schedule_args()[1].split(" ")[:2])
    assert (hour, minute) == (20, 15)
    ist = (hour * 60 + minute + 330) % (24 * 60)
    assert divmod(ist, 60) == (1, 45)
    # does not collide with the 21:00 IST (15:30 UTC) auto_reports job from 009
    assert (hour, minute) != (15, 30)


def test_cron_command_is_schema_qualified_select():
    assert _schedule_args()[2] == "select public.purge_old_pings()"


# ---- pg_cron guard identical to 009 ------------------------------------------------------------

def test_pg_cron_guard_matches_009():
    s009 = parse_file("009_reports.sql")
    d009 = [re.sub(r"\s+", " ", s.args[0].arg.sval).lower() for s in s009 if isinstance(s, ast.DoStmt)]
    assert len(DOS) == len(d009) == 2
    assert DOS[0] == d009[0]  # create extension, swallow failure with a notice
    norm = d009[1].replace("fa-auto-reports", JOB).replace("'30 15 * * *'", "'15 20 * * *'") \
                  .replace("public.auto_reports()", "public.purge_old_pings()")
    assert DOS[1] == norm


def test_missing_pg_cron_only_raises_notice():
    assert "raise notice" in DOS[0] and "exception when others" in DOS[0]
    assert "raise exception" not in DOS[1] and "raise notice" in DOS[1]
    assert "to_regclass('cron.job') is not null" in DOS[1]
    assert "extname = 'pg_cron'" in DOS[1]
