"""Edge-case and privilege-escalation tests for 002_rls.sql (T1.2a).

Static checks over the pglast AST. They complement test_002_rls.py and reuse its helpers.
"""
import re

import pglast
import pytest
from pglast import ast, enums

from tests.sql.sqlutil import MIGRATIONS, functions, grants, parse_file, policies
from tests.sql.test_002_rls import (
    TABLES,
    definer,
    fn_body,
    fname,
    func_names,
    is_constant_true,
    lang,
    opt,
    plpgsql_tree,
    role_names,
    sql_in_body,
    walk,
)

VIEW = "officer_last_location"
SQL_TEXT = (MIGRATIONS / "002_rls.sql").read_text(encoding="utf-8")
SCHEMA_TEXT = (MIGRATIONS / "001_schema.sql").read_text(encoding="utf-8")
STMTS = parse_file("002_rls.sql")
SCHEMA = parse_file("001_schema.sql")
OBJ_FUNC = enums.ObjectType.OBJECT_FUNCTION
OBJ_TABLE = enums.ObjectType.OBJECT_TABLE
ALL_IN_SCHEMA = enums.GrantTargetType.ACL_TARGET_ALL_IN_SCHEMA
GRANTED_FUNCS = {"ist_today", "is_active_officer", "is_admin", "set_officer_active"}
OWNER_COL = {"profiles": "id"}  # every other officer-readable table uses officer_id


def _sub(text, old, new):
    """Mutation helper: fail loudly if the anchor text is gone, so a mutation never no-ops."""
    assert old in text, old
    return text.replace(old, new)


def _parse(sql):
    return [s.stmt for s in pglast.parse_sql(sql)]


def _fn(name, stmts=None):
    return next(f for f in functions(stmts or (SCHEMA + STMTS)) if fname(f) == name)


def _fn_grants(stmts, name, is_grant):
    return [
        g for g in grants(stmts)
        if g.objtype == OBJ_FUNC and g.is_grant is is_grant
        and any(o.objname[-1].sval == name for o in g.objects)
    ]


def _officer_policies(stmts=None):
    return [p for p in policies(stmts or STMTS) if not p.policy_name.endswith("_admin_select")]


def _const_true_nodes(node):
    return [n for n in walk(node) if isinstance(n, ast.A_Const) and isinstance(n.val, ast.Boolean)
            and n.val.boolval]


def _uid_eq_cols(node):
    """Column names compared with `=` to auth.uid() anywhere under node."""
    cols = set()
    for n in walk(node):
        if isinstance(n, ast.A_Expr) and [s.sval for s in n.name] == ["="]:
            sides = [n.lexpr, n.rexpr]
            for a, b in (sides, sides[::-1]):
                if (isinstance(a, ast.ColumnRef) and isinstance(b, ast.FuncCall)
                        and [s.sval for s in b.funcname] == ["auth", "uid"]):
                    cols.add(a.fields[-1].sval)
    return cols


def _top_and_args(qual):
    """Conjuncts of a policy qual (the qual itself when it is not an AND)."""
    if isinstance(qual, ast.BoolExpr) and qual.boolop == enums.BoolExprType.AND_EXPR:
        return list(qual.args)
    return [qual]


# ---- AC8: parse ----

def test_002_parses_after_001_as_one_script():
    stmts = _parse(SCHEMA_TEXT + "\n" + SQL_TEXT)
    assert len(stmts) == len(SCHEMA) + len(STMTS)


def test_002_is_wrapped_in_one_transaction():
    kinds = [s.kind for s in STMTS if isinstance(s, ast.TransactionStmt)]
    assert kinds == [enums.TransactionStmtKind.TRANS_STMT_BEGIN,
                     enums.TransactionStmtKind.TRANS_STMT_COMMIT]
    assert isinstance(STMTS[0], ast.TransactionStmt) and isinstance(STMTS[-1], ast.TransactionStmt)


def test_every_plpgsql_body_in_both_migrations_parses():
    fns = [f for f in functions(SCHEMA + STMTS) if lang(f) == "plpgsql"]
    assert {fname(f) for f in fns} >= {"handle_new_user", "set_officer_active"}
    for f in fns:
        rtype = ".".join(n.sval for n in f.returnType.names)
        wrapped = (f"create function public.x() returns {rtype} language plpgsql "
                   f"as $b${fn_body(f)}$b$")
        assert pglast.parse_plpgsql(wrapped), fname(f)


def test_every_sql_body_parses():
    for f in functions(SCHEMA + STMTS):
        if lang(f) == "sql":
            assert pglast.parse_sql(fn_body(f)), fname(f)


# ---- AC1: revoke all from anon, public ----

def test_revoke_all_tables_precedes_every_table_grant():
    idx = [i for i, s in enumerate(STMTS) if isinstance(s, ast.GrantStmt) and not s.is_grant
           and s.targtype == ALL_IN_SCHEMA and s.objtype == OBJ_TABLE and not s.privileges
           and role_names(s.grantees) == {"anon", "public"}]
    assert len(idx) == 1
    for i, s in enumerate(STMTS):
        if isinstance(s, ast.GrantStmt) and s.is_grant and s.objtype == OBJ_TABLE:
            assert i > idx[0]


def test_revoke_all_targets_schema_public():
    g = next(s for s in grants(STMTS) if not s.is_grant and s.targtype == ALL_IN_SCHEMA
             and role_names(s.grantees) == {"anon", "public"})
    assert [o.sval for o in g.objects] == ["public"]


# ---- AC2: authenticated is select-only, per table and the view ----

def test_revoke_writes_from_authenticated_precedes_select_grant():
    rev = next(i for i, s in enumerate(STMTS) if isinstance(s, ast.GrantStmt) and not s.is_grant
               and s.targtype == ALL_IN_SCHEMA and role_names(s.grantees) == {"authenticated"})
    sel = [i for i, s in enumerate(STMTS) if isinstance(s, ast.GrantStmt) and s.is_grant
           and s.objtype == OBJ_TABLE]
    assert sel and all(i > rev for i in sel)


def test_select_grant_covers_exactly_tables_and_view():
    granted = {t.relname for g in grants(STMTS) if g.is_grant and g.objtype == OBJ_TABLE
               for t in g.objects}
    assert granted == TABLES | {VIEW}


def test_select_grant_is_schema_qualified_and_to_authenticated_only():
    for g in grants(STMTS):
        if g.is_grant and g.objtype == OBJ_TABLE:
            assert role_names(g.grantees) == {"authenticated"}
            assert [p.priv_name for p in g.privileges] == ["select"]
            for t in g.objects:
                assert t.schemaname == "public", t.relname


def test_no_grant_with_grant_option():
    for g in grants(STMTS):
        if g.is_grant:
            assert not g.grant_option


def test_no_grant_all_privileges():
    for g in grants(STMTS):
        if g.is_grant:
            assert g.privileges, "grant all"


def test_no_grant_to_anon_or_public_anywhere():
    """Covers table, function, schema and sequence grants."""
    for g in grants(STMTS):
        if g.is_grant:
            assert not ({"anon", "public"} & role_names(g.grantees)), g


def _adp(stmts):
    return [s for s in stmts if isinstance(s, ast.AlterDefaultPrivilegesStmt)]


def check_default_privileges_revoke_only(stmts):
    for s in _adp(stmts):
        assert not s.action.is_grant, "grant via alter default privileges"


def test_default_privileges_are_revoke_only_and_no_schema_grant():
    check_default_privileges_revoke_only(STMTS)
    for s in STMTS:
        if isinstance(s, ast.GrantStmt) and s.is_grant:
            assert s.objtype in (OBJ_TABLE, OBJ_FUNC), s.objtype


def _adp_revoked(objtype):
    """Roles whose default privileges on `objtype` in schema public are revoked."""
    out = set()
    for s in _adp(STMTS):
        schemas = {a.sval for o in s.options or [] if o.defname == "schemas" for a in o.arg}
        if "public" in schemas and not s.action.is_grant and s.action.objtype == objtype:
            out |= role_names(s.action.grantees)
    return out


def test_default_privileges_revoke_all_on_tables_from_anon_public():
    assert {"anon", "public"} <= _adp_revoked(OBJ_TABLE)
    tbl = [s for s in _adp(STMTS) if s.action.objtype == OBJ_TABLE and not s.action.is_grant]
    assert any(not s.action.privileges for s in tbl), "expected revoke ALL on tables"


def test_default_privileges_revoke_execute_on_functions_from_anon_public():
    assert {"anon", "public"} <= _adp_revoked(OBJ_FUNC)
    fn = [s for s in _adp(STMTS) if s.action.objtype == OBJ_FUNC and not s.action.is_grant]
    assert any(not s.action.privileges
               or "execute" in {p.priv_name for p in s.action.privileges} for s in fn)


def test_default_privileges_grant_is_caught():
    extra = "alter default privileges in schema public grant select on tables to anon;"
    stmts = _parse(SQL_TEXT + "\n" + extra + "\n")
    with pytest.raises(AssertionError):
        check_default_privileges_revoke_only(stmts)


def test_no_anon_grant_text_anywhere():
    assert not re.search(r"(?is)\bgrant\b[^;]*\bto\s+[^;]*\b(anon|public)\b", SQL_TEXT)


# ---- views: no security-definer view leaks rows past RLS ----

def _views(stmts):
    return [s for s in stmts if isinstance(s, ast.ViewStmt)]


def _security_invoker(v):
    o = next((o for o in v.options or [] if o.defname == "security_invoker"), None)
    return o is not None and str(getattr(o.arg, "sval", getattr(o.arg, "boolval", ""))).lower() in (
        "true", "on", "1")


def test_every_view_is_security_invoker():
    views = _views(SCHEMA + STMTS)
    assert VIEW in {v.view.relname for v in views}
    for v in views:
        assert _security_invoker(v), v.view.relname


def test_view_without_security_invoker_is_caught():
    sql = _sub(SCHEMA_TEXT, "with (security_invoker = true) ", "")
    v = next(v for v in _views(_parse(sql)) if v.view.relname == VIEW)
    assert not _security_invoker(v)


def test_view_reads_only_rls_protected_table():
    v = next(v for v in _views(SCHEMA) if v.view.relname == VIEW)
    assert {n.relname for n in walk(v.query) if isinstance(n, ast.RangeVar)} == {"location_pings"}


# ---- AC3: policies ----

def test_policy_tables_are_schema_qualified():
    for p in policies(STMTS):
        assert p.table.schemaname == "public", p.policy_name


def test_no_policy_has_with_check():
    """Select-only policies must not carry a WITH CHECK clause (it would imply a write path)."""
    for p in policies(STMTS):
        assert p.with_check is None, p.policy_name


def test_every_policy_is_permissive_select_with_using():
    for p in policies(STMTS):
        assert p.cmd_name == "select" and p.qual is not None, p.policy_name


def test_no_policy_on_view_or_unknown_table():
    assert {p.table.relname for p in policies(STMTS)} <= TABLES


def test_policy_names_unique_per_table():
    keys = [(p.table.relname, p.policy_name) for p in policies(STMTS)]
    assert len(keys) == len(set(keys))


def test_no_rls_disabled_or_policy_dropped():
    for s in STMTS:
        assert not isinstance(s, ast.DropStmt), s
        if isinstance(s, ast.AlterTableStmt):
            for c in s.cmds:
                assert c.subtype != enums.AlterTableType.AT_DisableRowSecurity


def test_no_policy_contains_literal_true():
    """Catches `using (x or true)` as well as `using (true)`."""
    for p in policies(STMTS):
        assert not _const_true_nodes(p.qual), p.policy_name


def test_or_true_mutation_is_caught():
    stmts = _parse(_sub(SQL_TEXT,
        "using (public.is_admin());\n\n-- attendance",
        "using (public.is_admin() or true);\n\n-- attendance"))
    p = next(p for p in policies(stmts) if p.policy_name == "shops_admin_select")
    assert _const_true_nodes(p.qual)


# ---- AC5: officer policies are own-row and active-officer only ----

def test_officer_policies_have_no_or():
    for p in _officer_policies():
        for n in walk(p.qual):
            assert not (isinstance(n, ast.BoolExpr) and n.boolop == enums.BoolExprType.OR_EXPR), \
                p.policy_name


def test_officer_policies_and_active_officer_at_top_level():
    for p in _officer_policies():
        conj = _top_and_args(p.qual)
        assert len(conj) >= 2, p.policy_name
        assert any(isinstance(c, ast.FuncCall)
                   and [s.sval for s in c.funcname] == ["public", "is_active_officer"]
                   for c in conj), p.policy_name


def test_officer_policies_compare_owner_column_with_uid():
    for p in _officer_policies():
        t = p.table.relname
        if t == "shops":
            continue
        conj = _top_and_args(p.qual)
        assert any(_uid_eq_cols(c) == {OWNER_COL.get(t, "officer_id")} for c in conj), p.policy_name


def test_profiles_officer_cannot_read_other_officers():
    pols = [p for p in policies(STMTS) if p.table.relname == "profiles"]
    assert {p.policy_name for p in pols} == {"profiles_own_select", "profiles_admin_select"}
    own = next(p for p in pols if p.policy_name == "profiles_own_select")
    assert _uid_eq_cols(own.qual) == {"id"}
    assert not any(isinstance(n, ast.SubLink) for n in walk(own.qual))
    ops = {n.name[0].sval for n in walk(own.qual) if isinstance(n, ast.A_Expr)}
    assert ops == {"="}


def test_profiles_or_mutation_is_caught():
    stmts = _parse(_sub(SQL_TEXT, "using (id = auth.uid() and public.is_active_officer());",
                                    "using (id = auth.uid() or public.is_active_officer());"))
    p = next(p for p in policies(stmts) if p.policy_name == "profiles_own_select")
    with pytest.raises(AssertionError):
        for n in walk(p.qual):
            assert not (isinstance(n, ast.BoolExpr) and n.boolop == enums.BoolExprType.OR_EXPR)


def test_shops_officer_subquery_correlated_to_shop_and_uid():
    p = next(p for p in policies(STMTS) if p.policy_name == "shops_officer_select")
    sub = next(n for n in walk(p.qual) if isinstance(n, ast.SubLink))
    assert sub.subLinkType == enums.SubLinkType.EXISTS_SUBLINK
    rv = [n for n in walk(sub.subselect) if isinstance(n, ast.RangeVar)]
    assert [(r.schemaname, r.relname) for r in rv] == [("public", "visits")]
    where = sub.subselect.whereClause
    cols = {tuple(f.sval for f in n.fields) for n in walk(where) if isinstance(n, ast.ColumnRef)}
    assert ("shops", "id") in cols
    assert "officer_id" in _uid_eq_cols(where)
    assert not _const_true_nodes(where)


def test_shops_officer_policy_negated_exists_is_caught():
    stmts = _parse(_sub(SQL_TEXT, "and exists (", "and not exists ("))
    p = next(p for p in policies(stmts) if p.policy_name == "shops_officer_select")
    sub = [n for n in walk(p.qual) if isinstance(n, ast.SubLink)]
    neg = [n for n in walk(p.qual) if isinstance(n, ast.BoolExpr)
           and n.boolop == enums.BoolExprType.NOT_EXPR]
    assert sub and neg


def test_shops_officer_policy_has_no_negation():
    p = next(p for p in policies(STMTS) if p.policy_name == "shops_officer_select")
    assert not [n for n in walk(p.qual) if isinstance(n, ast.BoolExpr)
                and n.boolop == enums.BoolExprType.NOT_EXPR]


def _pings_officer():
    return [p for p in _officer_policies() if p.table.relname == "location_pings"]


def test_location_pings_officer_policy_exists():
    pols = [p for p in policies(STMTS) if p.table.relname == "location_pings"]
    assert len(_pings_officer()) == 1
    assert len([p for p in pols if p.policy_name.endswith("_admin_select")]) == 1
    assert len(pols) == 2


def test_location_pings_officer_policy_is_exactly_own_row_and_active():
    (p,) = _pings_officer()
    assert p.cmd_name == "select" and role_names(p.roles) == {"authenticated"}
    assert p.with_check is None
    q = p.qual
    assert isinstance(q, ast.BoolExpr) and q.boolop == enums.BoolExprType.AND_EXPR
    assert len(q.args) == 2
    assert not [n for n in walk(q) if isinstance(n, ast.BoolExpr) and n is not q]
    assert not any(isinstance(n, ast.SubLink) for n in walk(q))
    assert func_names(q) == {"auth.uid", "public.is_active_officer"}
    eq = [a for a in q.args if isinstance(a, ast.A_Expr)]
    assert len(eq) == 1 and eq[0].name[0].sval == "="
    assert _uid_eq_cols(eq[0]) == {"officer_id"}
    fc = [a for a in q.args if isinstance(a, ast.FuncCall)]
    assert len(fc) == 1 and [s.sval for s in fc[0].funcname] == ["public", "is_active_officer"]
    assert not _const_true_nodes(q)


def test_location_pings_officer_or_mutation_is_caught():
    (p,) = _pings_officer()
    sql = SQL_TEXT.replace(" and public.is_active_officer()", " or public.is_active_officer()")
    stmts = _parse(sql)
    (m,) = [x for x in _officer_policies(stmts) if x.table.relname == "location_pings"]
    assert m.policy_name == p.policy_name
    assert isinstance(m.qual, ast.BoolExpr) and m.qual.boolop == enums.BoolExprType.OR_EXPR


def test_view_has_no_policy_of_its_own():
    """officer_last_location relies on security_invoker + location_pings RLS."""
    assert VIEW not in {p.table.relname for p in policies(SCHEMA + STMTS)}
    for s in STMTS:
        if isinstance(s, ast.AlterTableStmt):
            assert s.relation.relname != VIEW


def test_admin_policies_are_exactly_is_admin():
    for p in policies(STMTS):
        if p.policy_name.endswith("_admin_select"):
            assert isinstance(p.qual, ast.FuncCall), p.policy_name
            assert [s.sval for s in p.qual.funcname] == ["public", "is_admin"]


# ---- JWT / role spoofing: authorization must come from profiles, never the token ----

FORBIDDEN_FUNCS = {"auth.jwt", "auth.role", "auth.email", "current_setting"}
FORBIDDEN_WORDS = re.compile(
    r"(?i)\b(current_user|session_user|user_metadata|raw_user_meta_data|app_metadata|"
    r"request\.jwt)\b")


def _auth_exprs():
    """Policy quals plus every function body used for authorization."""
    out = [(p.policy_name, p.qual) for p in policies(STMTS)]
    for f in functions(SCHEMA + STMTS):
        if fname(f) in GRANTED_FUNCS:
            out += [(fname(f), s) for s in sql_in_body(f)]
    return out


def test_no_jwt_or_role_function_in_authorization():
    for name, node in _auth_exprs():
        assert not (func_names(node) & FORBIDDEN_FUNCS), name


def test_no_current_user_or_session_user_in_authorization():
    for name, node in _auth_exprs():
        bad = [n for n in walk(node) if isinstance(n, ast.SQLValueFunction)
               and n.op in (enums.SQLValueFunctionOp.SVFOP_CURRENT_USER,
                            enums.SQLValueFunctionOp.SVFOP_SESSION_USER,
                            enums.SQLValueFunctionOp.SVFOP_USER,
                            enums.SQLValueFunctionOp.SVFOP_CURRENT_ROLE)]
        assert not bad, name


def test_no_user_metadata_text_in_002():
    code = "\n".join(l for l in SQL_TEXT.splitlines() if not l.lstrip().startswith("--"))
    assert not FORBIDDEN_WORDS.search(code)


def test_jwt_user_metadata_mutation_is_caught():
    stmts = _parse(_sub(SQL_TEXT,
        "using (public.is_admin());\n\n-- attendance",
        "using ((auth.jwt()->'user_metadata'->>'role') = 'admin');\n\n-- attendance"))
    p = next(p for p in policies(stmts) if p.policy_name == "shops_admin_select")
    assert func_names(p.qual) & FORBIDDEN_FUNCS


def test_role_helpers_read_profiles_not_token():
    for name, col_val in (("is_admin", "admin"), ("is_active_officer", "officer")):
        (q,) = sql_in_body(_fn(name))
        rv = {(n.schemaname, n.relname) for n in walk(q) if isinstance(n, ast.RangeVar)}
        assert rv == {("public", "profiles")}, name
        assert _uid_eq_cols(q) == {"id"}, name
        consts = {n.val.sval for n in walk(q) if isinstance(n, ast.A_Const)
                  and isinstance(n.val, ast.String)}
        assert consts == {col_val}, name
        cols = {n.fields[-1].sval for n in walk(q) if isinstance(n, ast.ColumnRef)}
        assert {"id", "role", "active"} <= cols, name


# ---- AC4: security definer functions ----

def test_every_definer_function_in_001_and_002_has_empty_search_path():
    for f in functions(SCHEMA + STMTS):
        if definer(f):
            o = opt(f, "set")
            assert o and o.arg.name == "search_path", fname(f)
            assert [a.val.sval for a in o.arg.args or []] in ([""], []), fname(f)


def test_every_definer_revoked_from_public_and_anon():
    for f in functions(SCHEMA + STMTS):
        if definer(f):
            rev = _fn_grants(STMTS, fname(f), False)
            assert any({"public", "anon"} <= role_names(g.grantees) for g in rev), fname(f)


def test_every_function_in_002_revoked_from_public_and_anon():
    """Non-definer functions too: Postgres grants EXECUTE to PUBLIC by default."""
    for f in functions(STMTS):
        rev = _fn_grants(STMTS, fname(f), False)
        assert any({"public", "anon"} <= role_names(g.grantees) for g in rev), fname(f)


def test_granted_functions_go_to_authenticated_only():
    for name in GRANTED_FUNCS:
        gr = _fn_grants(STMTS, name, True)
        assert gr, name
        for g in gr:
            assert role_names(g.grantees) == {"authenticated"}, name
            assert [p.priv_name for p in g.privileges] == ["execute"], name


def test_handle_new_user_is_not_granted_to_anyone():
    """Orchestrator decision: trigger function, least privilege. Fails while any grant exists."""
    gr = _fn_grants(STMTS, "handle_new_user", True)
    assert not gr, f"handle_new_user granted to {[role_names(g.grantees) for g in gr]}"
    assert not re.search(r"(?is)\bgrant\b[^;]*\bhandle_new_user\b", SQL_TEXT)


def test_handle_new_user_revoked_from_public_anon_and_authenticated():
    rev = _fn_grants(STMTS, "handle_new_user", False)
    roles = set().union(*(role_names(g.grantees) for g in rev)) if rev else set()
    assert {"public", "anon", "authenticated"} <= roles, roles
    for g in rev:
        assert not g.privileges or "execute" in {p.priv_name for p in g.privileges}
    assert not _fn_grants(STMTS, "handle_new_user", True)


def test_handle_new_user_revoke_follows_its_create_in_001_order():
    """The revokes run in 002, after 001 created the function (no forward reference in 002)."""
    assert "handle_new_user" in {fname(f) for f in functions(SCHEMA)}
    assert "handle_new_user" not in {fname(f) for f in functions(STMTS)}


def test_function_grant_signatures_match_definitions():
    defs = {fname(f): [p.argType.names[-1].sval for p in f.parameters or []]
            for f in functions(SCHEMA + STMTS)}
    alias = {"boolean": "bool", "bool": "bool"}
    for g in grants(STMTS):
        if g.objtype != OBJ_FUNC:
            continue
        for o in g.objects:
            name = o.objname[-1].sval
            assert [s.sval for s in o.objname] == ["public", name], name
            assert name in defs, name
            got = [alias.get(t.names[-1].sval, t.names[-1].sval) for t in o.objargs or []]
            want = [alias.get(t, t) for t in defs[name]]
            assert got == want, (name, got, want)


def test_002_functions_are_schema_qualified():
    for f in functions(STMTS):
        assert [s.sval for s in f.funcname] == ["public", fname(f)]


def test_no_create_or_replace_of_001_definer_functions():
    for f in functions(STMTS):
        assert fname(f) not in {"is_admin", "handle_new_user"}
        assert not f.replace, fname(f)


def test_definer_bodies_have_no_dynamic_sql():
    for f in functions(STMTS):
        if definer(f) and lang(f) == "plpgsql":
            s = str(plpgsql_tree(f))
            assert "PLpgSQL_stmt_dynexecute" not in s, fname(f)


def test_helpers_are_stable_not_volatile():
    for name in ("ist_today", "is_active_officer", "is_admin"):
        assert opt(_fn(name), "volatility").arg.sval == "stable", name


# ---- AC7: ist_today ----

def test_ist_today_uses_at_time_zone_asia_kolkata_on_now():
    (q,) = sql_in_body(_fn("ist_today"))
    tz = [n for n in walk(q) if isinstance(n, ast.FuncCall)
          and [s.sval for s in n.funcname] == ["pg_catalog", "timezone"]]
    assert len(tz) == 1
    zone, ts = tz[0].args
    assert isinstance(zone, ast.A_Const) and zone.val.sval == "Asia/Kolkata"
    assert isinstance(ts, ast.FuncCall) and [s.sval for s in ts.funcname] == ["now"]


def test_ist_today_does_not_use_server_date_or_abbrev():
    body = fn_body(_fn("ist_today"))
    assert not re.search(r"(?i)current_date|'IST'|\+05:?30|localtimestamp", body)
    (q,) = sql_in_body(_fn("ist_today"))
    casts = [n for n in walk(q) if isinstance(n, ast.TypeCast)]
    assert casts and casts[0].typeName.names[-1].sval == "date"


def test_ist_today_returns_date_no_params():
    f = _fn("ist_today")
    assert not f.parameters
    assert f.returnType.names[-1].sval == "date"


# ---- AC6: set_officer_active ----

def _soa():
    return _fn("set_officer_active")


def _soa_body():
    body = plpgsql_tree(_soa())[0]["PLpgSQL_function"]["action"]["PLpgSQL_stmt_block"]["body"]
    # plpgsql appends an implicit RETURN to void functions; it is not a write.
    return [st for st in body if "PLpgSQL_stmt_return" not in st]


def test_soa_signature():
    f = _soa()
    assert [(p.name, p.argType.names[-1].sval) for p in f.parameters] == [
        ("p_id", "uuid"), ("p_active", "bool")]
    assert f.returnType.names[-1].sval == "void"
    assert definer(f)


def test_soa_statement_order_admin_then_found_then_update():
    body = _soa_body()
    kinds = [next(iter(s)) for s in body]
    assert kinds == ["PLpgSQL_stmt_if", "PLpgSQL_stmt_if", "PLpgSQL_stmt_execsql"]
    assert "not_admin" in str(body[0]) and "is_admin" in str(body[0])
    assert "not_found" in str(body[1])


def test_soa_not_found_guard_checks_target_role_officer():
    cond = _soa_body()[1]["PLpgSQL_stmt_if"]["cond"]["PLpgSQL_expr"]["query"]
    q = pglast.parse_sql("select " + cond)[0].stmt
    sub = next(n for n in walk(q) if isinstance(n, ast.SubLink))
    assert any(isinstance(n, ast.BoolExpr) and n.boolop == enums.BoolExprType.NOT_EXPR
               for n in walk(q))
    rv = {(n.schemaname, n.relname) for n in walk(sub) if isinstance(n, ast.RangeVar)}
    assert rv == {("public", "profiles")}
    consts = {n.val.sval for n in walk(sub) if isinstance(n, ast.A_Const)
              and isinstance(n.val, ast.String)}
    assert consts == {"officer"}
    cols = {n.fields[-1].sval for n in walk(sub) if isinstance(n, ast.ColumnRef)}
    assert {"id", "role", "p_id"} <= cols


def test_soa_raises_use_p0001_and_exact_messages():
    body = _soa_body()
    for stmt, msg in ((body[0], "not_admin"), (body[1], "not_found")):
        raise_ = stmt["PLpgSQL_stmt_if"]["then_body"][0]["PLpgSQL_stmt_raise"]
        vals = [o["PLpgSQL_raise_option"]["expr"]["PLpgSQL_expr"]["query"].strip()
                for o in raise_.get("options", [])]
        assert "'" + msg + "'" in vals, vals
        assert "'P0001'" in vals, vals


def test_soa_only_write_is_single_update_of_active():
    stmts = sql_in_body(_soa())
    writes = [s for s in stmts if isinstance(s, (ast.InsertStmt, ast.UpdateStmt, ast.DeleteStmt))]
    assert len(writes) == 1 and isinstance(writes[0], ast.UpdateStmt)
    u = writes[0]
    assert (u.relation.schemaname, u.relation.relname) == ("public", "profiles")
    assert [t.name for t in u.targetList] == ["active"]
    assert isinstance(u.targetList[0].val, ast.ColumnRef)
    assert u.targetList[0].val.fields[-1].sval == "p_active"
    assert u.fromClause is None or not u.fromClause
    ret = getattr(u, "returningClause", None) or getattr(u, "returningList", None)
    assert not ret


def test_soa_update_where_is_and_of_id_and_role_officer():
    u = next(s for s in sql_in_body(_soa()) if isinstance(s, ast.UpdateStmt))
    w = u.whereClause
    assert isinstance(w, ast.BoolExpr) and w.boolop == enums.BoolExprType.AND_EXPR
    pairs = set()
    for a in w.args:
        assert isinstance(a, ast.A_Expr) and a.name[0].sval == "="
        l, r = a.lexpr, a.rexpr
        rv = r.fields[-1].sval if isinstance(r, ast.ColumnRef) else r.val.sval
        pairs.add((l.fields[-1].sval, rv))
    assert pairs == {("id", "p_id"), ("role", "officer")}


def test_soa_role_change_mutation_is_caught():
    sql = _sub(SQL_TEXT, "set active = p_active where", "set active = p_active, role = 'admin' where")
    f = next(f for f in functions(_parse(sql)) if fname(f) == "set_officer_active")
    u = next(s for s in sql_in_body(f) if isinstance(s, ast.UpdateStmt))
    assert [t.name for t in u.targetList] != ["active"]


def test_soa_missing_role_filter_mutation_is_caught():
    sql = _sub(SQL_TEXT, "where id = p_id and role = 'officer';\nend",
                           "where id = p_id;\nend")
    f = next(f for f in functions(_parse(sql)) if fname(f) == "set_officer_active")
    u = next(s for s in sql_in_body(f) if isinstance(s, ast.UpdateStmt))
    assert not isinstance(u.whereClause, ast.BoolExpr)


def test_soa_does_not_touch_auth_schema():
    for s in sql_in_body(_soa()):
        for n in walk(s):
            if isinstance(n, ast.RangeVar):
                assert n.schemaname == "public"
