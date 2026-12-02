"""Edge-case static tests for 009_reports.sql (T3.5a; build-plan T3.5a, 2.9, 2.11).

Complements test_009_reports.py (not duplicated): statement order for a safe re-run, the exact
ACL statement set, volatility, schema-qualification under search_path '', IST keying and the
shape of the two pg_cron DO blocks (one schedule, unschedule first, guarded).
Behaviour on a real PostgreSQL lives in tests/pg/test_reports_edge_live.py.
"""
import re

import pglast
from pglast import ast

from tests.sql.sqlutil import MIGRATIONS, functions, grants, parse_file

SQL = (MIGRATIONS / "009_reports.sql").read_text(encoding="utf-8")
STMTS = parse_file("009_reports.sql")
FUNCS = {f.funcname[-1].sval: f for f in functions(STMTS)}
SIGS = {"reports_for_day": "date", "mark_report_read": "uuid", "auto_reports": ""}
API_ROLES = {"public", "anon", "authenticated", "service_role"}


def opts(name):
    return {o.defname: o.arg for o in FUNCS[name].options}


def body(name):
    return re.sub(r"\s+", " ", opts(name)["as"][0].sval).lower()


def do_bodies():
    out = []
    for s in STMTS:
        if isinstance(s, ast.DoStmt):
            out.append(re.sub(r"\s+", " ", s.args[0].arg.sval).lower())
    return out


def index_of(pred):
    for i, s in enumerate(STMTS):
        if pred(s):
            return i
    raise AssertionError("statement not found")


def acl(name):
    """[(is_grant, {roles})] for one function, in file order."""
    out = []
    for g in grants(STMTS):
        if any(o.objname[-1].sval == name for o in g.objects):
            roles = {(r.rolename or "public").lower() for r in g.grantees}
            out.append((bool(g.is_grant), roles))
    return out


# ---- re-run safety (AC4 idempotent, design: re-run keeps grants) --------------------------------

def test_every_create_is_preceded_by_its_drop_with_same_signature():
    for name, sig in SIGS.items():
        drop = index_of(lambda s, n=name: isinstance(s, ast.DropStmt)
                        and any(o.objname[-1].sval == n for o in s.objects))
        create = index_of(lambda s, n=name: isinstance(s, ast.CreateFunctionStmt) and s.funcname[-1].sval == n)
        assert drop < create, name
        assert f"drop function if exists public.{name}({sig});" in SQL
        assert STMTS[drop].missing_ok, name


def test_acl_statements_follow_create_so_rerun_restores_them():
    for name in SIGS:
        create = index_of(lambda s, n=name: isinstance(s, ast.CreateFunctionStmt) and s.funcname[-1].sval == n)
        for i, s in enumerate(STMTS):
            if isinstance(s, ast.GrantStmt) and any(o.objname[-1].sval == name for o in s.objects):
                assert i > create, name


def test_exact_acl_per_function():
    for n in ("reports_for_day", "mark_report_read"):
        assert acl(n) == [(False, {"public", "anon"}), (True, {"authenticated"})], n
    assert acl("auto_reports")[0] == (False, {"public", "anon", "authenticated", "service_role"})
    assert all(not g for g, _ in acl("auto_reports")), "auto_reports must never be granted"


def test_auto_reports_revoked_from_service_role_too():
    # 2.11: "Not executable by any API role". The Supabase default privileges (emulated in the stub)
    # grant execute on new public functions to service_role as well.
    revoked = set().union(*(r for g, r in acl("auto_reports") if not g))
    assert API_ROLES <= revoked, f"missing revoke for {API_ROLES - revoked}"


def test_no_grant_to_anon_public_or_service_role():
    for g in grants(STMTS):
        if g.is_grant:
            assert not {(r.rolename or "public").lower() for r in g.grantees} & {"public", "anon", "service_role"}


def test_wrapped_in_single_transaction():
    tx = [s for s in STMTS if isinstance(s, ast.TransactionStmt)]
    assert len(tx) == 2 and STMTS[0] is tx[0] and STMTS[-1] is tx[1]


# ---- function attributes (2.11) -----------------------------------------------------------------

def test_definer_and_empty_search_path_per_function():
    for n in SIGS:
        o = opts(n)
        assert o["security"].boolval is True, n
        sp = [x for x in FUNCS[n].options if x.defname == "set"]
        assert len(sp) == 1 and sp[0].arg.name == "search_path", n
        assert [a.val.sval for a in sp[0].arg.args] == [""], n


def test_volatility():
    assert opts("reports_for_day")["volatility"].sval == "stable"
    # writers must stay volatile: a stable function cannot UPDATE
    for n in ("mark_report_read", "auto_reports"):
        assert "volatility" not in opts(n) or opts(n)["volatility"].sval == "volatile", n


def test_return_types():
    rt = {n: ".".join(x.sval for x in FUNCS[n].returnType.names) for n in SIGS}
    assert rt["mark_report_read"] == "jsonb"
    assert rt["auto_reports"] in ("int", "pg_catalog.int4")
    assert FUNCS["reports_for_day"].returnType.setof


def test_bodies_parse_as_plpgsql():
    for n in SIGS:
        ret = {"reports_for_day": "setof record", "mark_report_read": "jsonb", "auto_reports": "int"}[n]
        assert pglast.parse_plpgsql(f"create function x() returns {ret} language plpgsql as $f${opts(n)['as'][0].sval}$f$;")


# ---- search_path '' means every relation and non-catalog call is qualified ----------------------

def test_relations_schema_qualified():
    for n in SIGS:
        for kw, ident in re.findall(r"\b(from|join|update|into|exists \(select 1 from)\s+([a-z_][\w.]*)", body(n)):
            if kw == "into" and not ident.startswith("public."):
                continue  # select ... into v_row (a variable)
            assert ident.startswith(("public.", "pg_catalog.")), (n, kw, ident)


def test_now_and_helpers_qualified():
    for n in SIGS:
        b = body(n)
        assert not re.search(r"(?<![.\w])now\(\)", b), n
        assert not re.search(r"(?<![.\w])(is_admin|ist_today|build_daily_report|to_jsonb)\(", b), n
        assert "execute " not in b.replace("perform", ""), n


# ---- AC1 / IST ----------------------------------------------------------------------------------

def test_reports_for_day_keys_both_joins_on_p_date_not_clock():
    b = body("reports_for_day")
    assert "a.work_date = p_date" in b
    assert "r.work_date = p_date" in b
    assert "ist_today" not in b and "now()" not in b and "current_date" not in b
    assert b.count("left join") == 2  # officers without attendance/report still listed


def test_status_case_order_report_wins():
    b = body("reports_for_day")
    pos = [b.index(f"'{s}'") for s in ("auto_sent", "sent", "not_checked_in", "working", "checked_in")]
    assert pos == sorted(pos)
    assert "r.sent_via = 'auto' then 'auto_sent'" in b


def test_admin_check_is_first_statement():
    for n in ("reports_for_day", "mark_report_read"):
        b = body(n)
        assert b.index("public.is_admin()") < min(b.index(k) for k in ("select", "update") if k in b), n


def test_auto_reports_uses_ist_today_not_current_date():
    b = body("auto_reports")
    assert "public.ist_today()" in b
    assert "current_date" not in b and "at time zone" not in b


def test_auto_reports_recheck_after_lock_inside_subtransaction():
    b = body("auto_reports")
    lock = b.index("for update")
    assert b.index("begin perform 1 from public.attendance") < lock
    assert b.index("if not exists (select 1 from public.daily_reports", lock) > lock
    assert b.index("v_count := v_count + 1") > b.index("public.build_daily_report")
    assert b.index("exception when others") > b.index("v_count := v_count + 1")


def test_mark_report_read_never_overwrites_and_targets_only_id():
    b = body("mark_report_read")
    assert "set read_at = coalesce(read_at, pg_catalog.now()) where id = p_id" in b
    assert b.count("update ") == 1
    assert "not found" in b


# ---- AC4 cron -----------------------------------------------------------------------------------

def test_exactly_one_schedule_and_it_is_after_unschedule_in_same_guarded_block():
    blocks = do_bodies()
    assert len(blocks) == 2
    ext, sched = blocks
    assert "create extension if not exists pg_cron" in ext and "exception when others" in ext
    assert SQL.count("cron.schedule(") == 1
    assert "cron.schedule(" in sched and "cron.unschedule(" in sched
    guard = sched.index("pg_catalog.to_regclass('cron.job') is not null")
    assert guard < sched.index("cron.unschedule(") < sched.index("cron.schedule(")
    assert "where j.jobname = 'fa-auto-reports'" in sched


def test_schedule_is_2100_ist_and_calls_qualified_function():
    m = re.search(r"cron\.schedule\('([^']+)', '([^']+)', '([^']+)'\)", SQL)
    name, spec, cmd = m.groups()
    assert name == "fa-auto-reports"
    minute, hour, *rest = spec.split()
    assert rest == ["*", "*", "*"]
    assert (int(hour) * 60 + int(minute) + 330) % 1440 == 21 * 60  # UTC + 05:30 = 21:00 IST
    assert cmd == "select public.auto_reports()"


def test_extension_block_before_schedule_block():
    i_ext = index_of(lambda s: isinstance(s, ast.DoStmt) and "create extension" in s.args[0].arg.sval)
    i_sch = index_of(lambda s: isinstance(s, ast.DoStmt) and "cron.schedule" in s.args[0].arg.sval)
    i_auto = index_of(lambda s: isinstance(s, ast.CreateFunctionStmt) and s.funcname[-1].sval == "auto_reports")
    assert i_auto < i_ext < i_sch
