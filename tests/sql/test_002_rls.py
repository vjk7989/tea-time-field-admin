import re

import pglast
import pytest
from pglast import ast, enums

from tests.sql.sqlutil import MIGRATIONS, functions, grants, parse_file, policies

TABLES = {"profiles", "shops", "attendance", "visits", "photos", "location_pings", "daily_reports"}
SQL_TEXT = (MIGRATIONS / "002_rls.sql").read_text(encoding="utf-8")
STMTS = parse_file("002_rls.sql")
PUBLIC_ROLE = enums.RoleSpecType.ROLESPEC_PUBLIC


def walk(node):
    """Yield every AST node under node."""
    if isinstance(node, ast.Node):
        yield node
        for v in (getattr(node, a) for a in node.__slots__):
            yield from walk(v)
    elif isinstance(node, (list, tuple)):
        for v in node:
            yield from walk(v)


def func_names(node):
    return {".".join(s.sval for s in n.funcname) for n in walk(node) if isinstance(n, ast.FuncCall)}


def role_names(role_specs):
    return {"public" if r.roletype == PUBLIC_ROLE else r.rolename for r in role_specs or []}


def opt(fn, name):
    return next((o for o in fn.options or [] if o.defname == name), None)


def definer(fn):
    o = opt(fn, "security")
    return bool(o and o.arg.boolval)


def fname(fn):
    return fn.funcname[-1].sval


def lang(fn):
    return opt(fn, "language").arg.sval


def fn_body(fn):
    return opt(fn, "as").arg[0].sval


def search_path_empty(fn):
    o = opt(fn, "set")
    if not o or o.arg.name != "search_path":
        return False
    return [a.val.sval for a in o.arg.args or []] in ([""], [])


def plpgsql_tree(fn):
    return pglast.parse_plpgsql(
        f"create function public.x() returns void language plpgsql as $b${fn_body(fn)}$b$"
    )


def sql_in_body(fn):
    """Parsed statements for the queries inside a function body."""
    if lang(fn) == "sql":
        return [s.stmt for s in pglast.parse_sql(fn_body(fn))]
    queries = []

    def collect(o):
        if isinstance(o, dict):
            for k, v in o.items():
                if k == "query" and isinstance(v, str):
                    queries.append(v.strip())
                else:
                    collect(v)
        elif isinstance(o, list):
            for v in o:
                collect(v)

    collect(plpgsql_tree(fn))
    out = []
    for q in queries:
        if not re.match(r"(?i)(select|insert|update|delete)\b", q):
            q = "select " + q
        out.append(pglast.parse_sql(q)[0].stmt)
    return out


# ---- check functions (reused by the mutation tests) ----

def check_policies_cover_tables(stmts):
    covered = {p.table.relname for p in policies(stmts)}
    assert covered == TABLES, TABLES ^ covered


def check_policies_to_authenticated(stmts):
    for p in policies(stmts):
        assert role_names(p.roles) == {"authenticated"}, p.policy_name


def check_policies_select_only(stmts):
    for p in policies(stmts):
        assert p.cmd_name == "select", p.policy_name


def check_definer_hardened(sql):
    stmts = [s.stmt for s in pglast.parse_sql(sql)]
    for fn in functions(stmts):
        if definer(fn):
            assert search_path_empty(fn), fname(fn)


def is_constant_true(qual):
    """True when the expression has no column or function reference (e.g. `true`)."""
    return qual is None or not any(isinstance(n, (ast.ColumnRef, ast.FuncCall)) for n in walk(qual))


# ---- policy tests ----

def test_parses():
    assert STMTS


def test_every_table_has_policy():
    check_policies_cover_tables(STMTS)


def test_every_policy_to_authenticated_only():
    assert policies(STMTS)
    check_policies_to_authenticated(STMTS)


def test_no_write_policies():
    check_policies_select_only(STMTS)


def test_officer_policies_use_uid_and_active_officer():
    officer = [p for p in policies(STMTS) if not p.policy_name.endswith("_admin_select")]
    assert {p.table.relname for p in officer} == TABLES
    for p in officer:
        fns = func_names(p.qual)
        assert "public.is_active_officer" in fns, p.policy_name
        assert "auth.uid" in fns, p.policy_name


def test_admin_policies_use_is_admin():
    admin = [p for p in policies(STMTS) if p.policy_name.endswith("_admin_select")]
    assert {p.table.relname for p in admin} == TABLES
    for p in admin:
        assert "public.is_admin" in func_names(p.qual), p.policy_name


def test_location_pings_own_and_admin():
    pols = {p.policy_name for p in policies(STMTS) if p.table.relname == "location_pings"}
    assert pols == {"location_pings_own_select", "location_pings_admin_select"}


def test_default_privileges_locked():
    adp = [s for s in STMTS if isinstance(s, ast.AlterDefaultPrivilegesStmt)]
    kinds = {s.action.objtype for s in adp if not s.action.is_grant
             and role_names(s.action.grantees) == {"anon", "public"}}
    assert kinds == {enums.ObjectType.OBJECT_TABLE, enums.ObjectType.OBJECT_FUNCTION}


def test_no_policy_is_constant_true():
    for p in policies(STMTS):
        assert not is_constant_true(p.qual), p.policy_name


def test_shops_officer_policy_requires_own_visit():
    p = next(p for p in policies(STMTS) if p.policy_name == "shops_officer_select")
    assert any(isinstance(n, ast.SubLink) for n in walk(p.qual))
    assert {n.relname for n in walk(p.qual) if isinstance(n, ast.RangeVar)} == {"visits"}
    cols = {tuple(f.sval for f in n.fields) for n in walk(p.qual) if isinstance(n, ast.ColumnRef)}
    assert ("v", "shop_id") in cols and ("v", "officer_id") in cols


# ---- grant tests ----

def test_revoke_all_from_anon_public_on_tables():
    ok = [
        g for g in grants(STMTS)
        if not g.is_grant
        and g.targtype == enums.GrantTargetType.ACL_TARGET_ALL_IN_SCHEMA
        and g.objtype == enums.ObjectType.OBJECT_TABLE
        and not g.privileges
        and role_names(g.grantees) == {"anon", "public"}
    ]
    assert len(ok) == 1


def test_revoke_writes_from_authenticated_then_grant_select():
    rev = [
        g for g in grants(STMTS)
        if not g.is_grant
        and g.targtype == enums.GrantTargetType.ACL_TARGET_ALL_IN_SCHEMA
        and role_names(g.grantees) == {"authenticated"}
    ]
    assert len(rev) == 1
    assert {p.priv_name for p in rev[0].privileges} == {"insert", "update", "delete", "truncate"}
    sel = {
        t.relname
        for g in grants(STMTS)
        if g.is_grant and g.objtype == enums.ObjectType.OBJECT_TABLE
        and [p.priv_name for p in g.privileges] == ["select"]
        and role_names(g.grantees) == {"authenticated"}
        for t in g.objects
    }
    assert TABLES <= sel


def test_anon_in_no_grant():
    for g in grants(STMTS):
        if g.is_grant:
            assert not ({"anon", "public"} & role_names(g.grantees))
            if g.objtype == enums.ObjectType.OBJECT_TABLE:
                assert [p.priv_name for p in g.privileges] == ["select"]


# ---- function tests ----

def test_definer_functions_hardened():
    check_definer_hardened(SQL_TEXT)
    assert {"is_active_officer", "set_officer_active"} <= {
        fname(f) for f in functions(STMTS) if definer(f)
    }


def _fn_acl():
    revoked, granted = {}, {}
    for g in grants(STMTS):
        if g.objtype == enums.ObjectType.OBJECT_FUNCTION:
            for o in g.objects:
                (granted if g.is_grant else revoked)[o.objname[-1].sval] = role_names(g.grantees)
    return revoked, granted


def test_definer_functions_revoke_and_grant():
    revoked, granted = _fn_acl()
    all_defs = {fname(f) for f in functions(parse_file("001_schema.sql") + STMTS) if definer(f)}
    assert {"is_admin", "handle_new_user", "is_active_officer", "set_officer_active"} <= all_defs
    for name in all_defs - {"handle_new_user"}:
        assert revoked.get(name) == {"public", "anon"}, name
        assert granted.get(name) == {"authenticated"}, name
    # trigger-only function: nobody may execute it directly
    assert revoked.get("handle_new_user") == {"public", "anon", "authenticated"}
    assert "handle_new_user" not in granted


def test_revoke_then_grant_follow_function():
    pos = {}
    for i, s in enumerate(STMTS):
        if isinstance(s, ast.CreateFunctionStmt):
            pos[("create", fname(s))] = i
        elif isinstance(s, ast.GrantStmt) and s.objtype == enums.ObjectType.OBJECT_FUNCTION:
            pos[("grant" if s.is_grant else "revoke", s.objects[0].objname[-1].sval)] = i
    for (kind, name), i in list(pos.items()):
        if kind == "create":
            assert i < pos[("revoke", name)] < pos[("grant", name)], name


def test_definer_references_schema_qualified():
    for fn in functions(STMTS):
        if not definer(fn):
            continue
        for stmt in sql_in_body(fn):
            for n in walk(stmt):
                if isinstance(n, ast.RangeVar):
                    assert n.schemaname == "public", (fname(fn), n.relname)
                if isinstance(n, ast.FuncCall):
                    assert len(n.funcname) == 2, (fname(fn), n.funcname[0].sval)


def test_plpgsql_bodies_parse():
    n = 0
    for fn in functions(STMTS):
        if lang(fn) == "plpgsql":
            assert plpgsql_tree(fn)
            n += 1
    assert n >= 1


def test_ist_today_contract():
    fn = next(f for f in functions(STMTS) if fname(f) == "ist_today")
    assert not definer(fn)
    assert opt(fn, "volatility").arg.sval == "stable"
    assert "Asia/Kolkata" in fn_body(fn)


# ---- set_officer_active ----

def _soa():
    return next(f for f in functions(STMTS) if fname(f) == "set_officer_active")


def test_set_officer_active_raises_on_non_admin_text():
    body = fn_body(_soa())
    assert re.search(
        r"if\s+not\s+public\.is_admin\(\)\s+then\s+raise exception[^;]*'not_admin'", body, re.S
    )
    assert "'not_found'" in body


def test_set_officer_active_guard_ast():
    block = plpgsql_tree(_soa())[0]["PLpgSQL_function"]["action"]["PLpgSQL_stmt_block"]["body"]
    first = block[0]["PLpgSQL_stmt_if"]
    cond = first["cond"]["PLpgSQL_expr"]["query"].lower()
    assert "is_admin" in cond and "not" in cond
    assert "PLpgSQL_stmt_raise" in first["then_body"][0]
    assert "not_admin" in str(first["then_body"][0])
    assert "PLpgSQL_stmt_execsql" not in str(first["then_body"])


def test_set_officer_active_cannot_target_admin_or_change_role():
    upd = [s for s in sql_in_body(_soa()) if isinstance(s, ast.UpdateStmt)]
    assert len(upd) == 1
    assert [t.name for t in upd[0].targetList] == ["active"]
    where = {
        n.fields[-1].sval: n for n in walk(upd[0].whereClause) if isinstance(n, ast.ColumnRef)
    }
    assert "role" in where
    consts = {n.val.sval for n in walk(upd[0].whereClause) if isinstance(n, ast.A_Const)
              and isinstance(n.val, ast.String)}
    assert "officer" in consts and "admin" not in consts


# ---- mutation tests: the checks must catch regressions ----

def _mutated(old, new):
    assert old in SQL_TEXT
    return [s.stmt for s in pglast.parse_sql(SQL_TEXT.replace(old, new))]


def test_missing_policy_is_caught():
    stmts = [s for s in STMTS
             if not (isinstance(s, ast.CreatePolicyStmt) and s.table.relname == "daily_reports")]
    with pytest.raises(AssertionError):
        check_policies_cover_tables(stmts)


def test_definer_without_search_path_is_caught():
    sql = SQL_TEXT.replace("security definer set search_path = ''", "security definer")
    with pytest.raises(AssertionError):
        check_definer_hardened(sql)


def test_policy_to_anon_is_caught():
    stmts = _mutated("on public.location_pings for select to authenticated",
                     "on public.location_pings for select to anon")
    with pytest.raises(AssertionError):
        check_policies_to_authenticated(stmts)


def test_write_policy_is_caught():
    stmts = _mutated("on public.location_pings for select", "on public.location_pings for all")
    with pytest.raises(AssertionError):
        check_policies_select_only(stmts)


def test_using_true_is_caught():
    old = SQL_TEXT[SQL_TEXT.index("create policy shops_officer_select"):
                   SQL_TEXT.index("create policy shops_admin_select")]
    stmts = _mutated(old, "create policy shops_officer_select on public.shops for select "
                          "to authenticated using (true);\n")
    p = next(p for p in policies(stmts) if p.policy_name == "shops_officer_select")
    assert is_constant_true(p.qual)
