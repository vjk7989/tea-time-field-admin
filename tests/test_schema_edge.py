"""Edge-case tests for supabase/migrations/001_schema.sql (T1.1).

Walks the pglast AST. CHECK constraints are evaluated by a small SQL
three-valued-logic interpreter, so the tests check row outcomes, not text.
"""
import re
from decimal import Decimal
from pathlib import Path

import pglast
import pytest
from pglast import ast, enums

SQL_PATH = Path(__file__).parent.parent / "supabase" / "migrations" / "001_schema.sql"
SQL = SQL_PATH.read_text(encoding="utf-8")
STMTS = [s.stmt for s in pglast.parse_sql(SQL)]

TABLES = ("profiles", "shops", "attendance", "visits", "photos", "location_pings", "daily_reports")
ENUM_LABELS = {
    "user_role": ("officer", "admin"),
    "visit_outcome": ("order", "not_converted"),
    "joint_role": ("TSM", "SSO"),
    "report_via": ("finish", "auto"),
    "photo_kind": ("checkin_selfie", "shop_front", "shop_banner", "shop_selfie"),
}
C = enums.ConstrType


# ---------------------------------------------------------------- helpers
def _tables():
    return {s.relation.relname: s for s in STMTS if isinstance(s, ast.CreateStmt)}


def _columns(table):
    return {e.colname: e for e in _tables()[table].tableElts if isinstance(e, ast.ColumnDef)}


def _col_constraints(table, col, contype):
    return [c for c in (_columns(table)[col].constraints or ()) if c.contype == contype]


def _table_constraints(table, contype):
    return [
        e for e in _tables()[table].tableElts
        if isinstance(e, ast.Constraint) and e.contype == contype
    ]


def _unique_sets(table):
    """Every unique key on a table: column-level and table-level, as frozensets."""
    out = {frozenset(k.sval for k in c.keys) for c in _table_constraints(table, C.CONSTR_UNIQUE)}
    for name, col in _columns(table).items():
        if any(c.contype == C.CONSTR_UNIQUE for c in (col.constraints or ())):
            out.add(frozenset({name}))
    return out


def _checks(table):
    """All CHECK expressions on a table (column- and table-level)."""
    exprs = [c.raw_expr for c in _table_constraints(table, C.CONSTR_CHECK)]
    for col in _columns(table).values():
        exprs += [c.raw_expr for c in (col.constraints or ()) if c.contype == C.CONSTR_CHECK]
    return exprs


def _function(name):
    return next(
        s for s in STMTS
        if isinstance(s, ast.CreateFunctionStmt) and s.funcname[-1].sval == name
    )


def _fn_option(fn, defname):
    return next((o for o in fn.options if o.defname == defname), None)


def _fn_body(fn):
    return _fn_option(fn, "as").arg[0].sval


def _walk(node):
    """Yield every pglast Node under node (inclusive)."""
    if isinstance(node, ast.Node):
        yield node
        for attr in node:
            yield from _walk(getattr(node, attr))
    elif isinstance(node, (tuple, list)):
        for x in node:
            yield from _walk(x)


def _const(a):
    if a.isnull:
        return None
    v = a.val
    if isinstance(v, ast.String):
        return v.sval
    if isinstance(v, ast.Integer):
        return v.ival
    if isinstance(v, ast.Float):
        return Decimal(v.fval)
    if isinstance(v, ast.Boolean):
        return v.boolval
    raise NotImplementedError(v)


def _eval(e, row):
    """SQL three-valued evaluation. Returns True / False / None (unknown)."""
    if isinstance(e, ast.ColumnRef):
        return row.get(e.fields[-1].sval)
    if isinstance(e, ast.A_Const):
        return _const(e)
    if isinstance(e, ast.TypeCast):
        return _eval(e.arg, row)
    if isinstance(e, ast.NullTest):
        is_null = _eval(e.arg, row) is None
        return is_null if e.nulltesttype == enums.NullTestType.IS_NULL else not is_null
    if isinstance(e, ast.BoolExpr):
        vals = [_eval(a, row) for a in e.args]
        if e.boolop == enums.BoolExprType.NOT_EXPR:
            return None if vals[0] is None else not vals[0]
        if e.boolop == enums.BoolExprType.AND_EXPR:
            if any(v is False for v in vals):
                return False
            return None if any(v is None for v in vals) else True
        if any(v is True for v in vals):
            return True
        return None if any(v is None for v in vals) else False
    if isinstance(e, ast.FuncCall):
        fname = e.funcname[-1].sval
        args = [_eval(a, row) for a in (e.args or ())]
        if fname == "num_nonnulls":
            return sum(a is not None for a in args)
        raise NotImplementedError(fname)
    if isinstance(e, ast.A_Expr) and e.kind == enums.A_Expr_Kind.AEXPR_OP:
        op = e.name[-1].sval
        left, right = _eval(e.lexpr, row), _eval(e.rexpr, row)
        if left is None or right is None:
            return None
        if op == "~":
            # Postgres ARE: '$' matches only at end of string (Python's also before a final newline).
            pattern = right[:-1] + r"\Z" if right.endswith("$") else right
            return re.search(pattern, left) is not None
        if isinstance(left, (int, Decimal)) or isinstance(right, (int, Decimal)):
            left, right = Decimal(str(left)), Decimal(str(right))
        return {
            "=": left == right, "<>": left != right, ">=": left >= right,
            "<=": left <= right, ">": left > right, "<": left < right,
        }[op]
    raise NotImplementedError(type(e).__name__)


def _row_ok(table, row):
    """A row passes CHECK constraints when no expression evaluates to FALSE."""
    return all(_eval(e, row) is not False for e in _checks(table))


# ---------------------------------------------------------------- AC 1: parses
def test_schema_parses_and_round_trips():
    assert STMTS
    # Deparse and re-parse: the AST survives a round trip (no parser-specific trick).
    again = pglast.parse_sql(pglast.prettify(SQL))
    assert len(again) == len(STMTS)


# ---------------------------------------------------------------- AC 2: transaction, extension, enums
def test_schema_single_transaction_wraps_everything():
    tx = [s for s in STMTS if isinstance(s, ast.TransactionStmt)]
    assert len(tx) == 2
    assert STMTS[0].kind == enums.TransactionStmtKind.TRANS_STMT_BEGIN
    assert STMTS[-1].kind == enums.TransactionStmtKind.TRANS_STMT_COMMIT


def test_schema_creates_citext_before_use():
    ext_idx = next(
        i for i, s in enumerate(STMTS)
        if isinstance(s, ast.CreateExtensionStmt) and s.extname == "citext"
    )
    first_table = next(i for i, s in enumerate(STMTS) if isinstance(s, ast.CreateStmt))
    assert ext_idx < first_table


@pytest.mark.parametrize("name,labels", sorted(ENUM_LABELS.items()))
def test_schema_enum_exact_labels(name, labels):
    stmt = next(
        s for s in STMTS
        if isinstance(s, ast.CreateEnumStmt) and s.typeName[-1].sval == name
    )
    assert tuple(v.sval for v in stmt.vals) == labels  # exact, ordered, case-sensitive


def test_schema_no_extra_enums():
    names = {s.typeName[-1].sval for s in STMTS if isinstance(s, ast.CreateEnumStmt)}
    assert names == set(ENUM_LABELS)


# ---------------------------------------------------------------- AC 3: tables and constraints
def test_schema_exact_table_set():
    assert set(_tables()) == set(TABLES)


def test_schema_attendance_unique_officer_day():
    assert frozenset({"officer_id", "work_date"}) in _unique_sets("attendance")


@pytest.mark.parametrize(
    "row,ok",
    [
        ({"joint_working": False, "joint_role": None, "joint_name": None}, True),
        ({"joint_working": True, "joint_role": "TSM", "joint_name": "Ravi"}, True),
        ({"joint_working": True, "joint_role": None, "joint_name": "Ravi"}, False),
        ({"joint_working": True, "joint_role": "SSO", "joint_name": None}, False),
        ({"joint_working": True, "joint_role": "SSO", "joint_name": ""}, False),
        ({"joint_working": True, "joint_role": None, "joint_name": None}, False),
        ({"joint_working": False, "joint_role": "TSM", "joint_name": None}, False),
        ({"joint_working": False, "joint_role": None, "joint_name": "Ravi"}, False),
        ({"joint_working": False, "joint_role": None, "joint_name": ""}, False),
    ],
    ids=[
        "solo-ok", "joint-full-ok", "joint-null-role", "joint-null-name", "joint-empty-name",
        "joint-nothing", "solo-with-role", "solo-with-name", "solo-with-empty-name",
    ],
)
def test_schema_attendance_joint_check(row, ok):
    assert _row_ok("attendance", row) is ok


def test_schema_attendance_joint_working_not_null():
    # If joint_working were nullable, NULL makes the CHECK unknown and the row slips through.
    assert _col_constraints("attendance", "joint_working", C.CONSTR_NOTNULL)
    assert not _row_ok("attendance", {"joint_working": None, "joint_role": "TSM", "joint_name": ""}) \
        or _col_constraints("attendance", "joint_working", C.CONSTR_NOTNULL)


@pytest.mark.parametrize(
    "row,ok",
    [
        ({"outcome": "order", "order_notes": "10 boxes", "order_value": 0}, True),
        ({"outcome": "order", "order_notes": None, "order_value": 100}, False),
        ({"outcome": "not_converted", "order_notes": None, "order_value": None}, True),
        ({"outcome": "order", "order_notes": "x", "order_value": Decimal("-0.01")}, False),
        ({"outcome": "order", "order_notes": "x", "order_value": None}, True),
        ({"outcome": "order", "order_notes": "x", "order_value": Decimal("0.00")}, True),
    ],
    ids=["order-ok-zero", "order-no-notes", "not-converted-ok", "negative-value",
         "null-value", "zero-boundary"],
)
def test_schema_visits_order_checks(row, ok):
    assert _row_ok("visits", row) is ok


def test_schema_visits_order_empty_notes_rejected():
    """Edge: '' passes `order_notes is not null`. AC: order_notes required when outcome='order'.
    attendance.joint_name guards against '' the same way, so visits should too."""
    assert not _row_ok("visits", {"outcome": "order", "order_notes": "", "order_value": 1})


def test_schema_visits_client_key_unique_not_null():
    assert frozenset({"client_key"}) in _unique_sets("visits")
    assert _col_constraints("visits", "client_key", C.CONSTR_NOTNULL)


@pytest.mark.parametrize("col", ["attendance_id", "shop_id", "officer_id", "outcome"])
def test_schema_visits_required_columns(col):
    assert _col_constraints("visits", col, C.CONSTR_NOTNULL)


@pytest.mark.parametrize(
    "att,visit,ok",
    [("a", None, True), (None, "v", True), (None, None, False), ("a", "v", False)],
    ids=["attendance-only", "visit-only", "neither", "both"],
)
def test_schema_photos_exactly_one_parent(att, visit, ok):
    assert _row_ok("photos", {"attendance_id": att, "visit_id": visit}) is ok


def test_schema_photos_unique_per_parent_and_kind():
    u = _unique_sets("photos")
    assert frozenset({"visit_id", "kind"}) in u
    assert frozenset({"attendance_id", "kind"}) in u


@pytest.mark.parametrize("col", ["officer_id", "kind", "path", "lat", "lng", "accuracy_m", "taken_at"])
def test_schema_photos_required_columns(col):
    assert _col_constraints("photos", col, C.CONSTR_NOTNULL)


def test_schema_shops_phone_columns():
    for col in ("phone_enc", "phone_hash"):
        assert _col_constraints("shops", col, C.CONSTR_NOTNULL), col
    assert frozenset({"phone_hash"}) in _unique_sets("shops")
    # Encrypted phone must not be unique-indexed (random IV) and no plaintext phone column exists.
    assert frozenset({"phone_enc"}) not in _unique_sets("shops")
    assert "phone" not in _columns("shops")


def test_schema_daily_reports_unique_officer_day():
    assert frozenset({"officer_id", "work_date"}) in _unique_sets("daily_reports")


def test_schema_profiles_username_citext_unique():
    col = _columns("profiles")["username"]
    assert col.typeName.names[-1].sval == "citext"
    assert _col_constraints("profiles", "username", C.CONSTR_UNIQUE)
    assert _col_constraints("profiles", "username", C.CONSTR_NOTNULL)


@pytest.mark.parametrize(
    "username,ok",
    [
        ("abc", True),                 # min length 3
        ("ab", False),                 # 2: below min
        ("a" * 30, True),              # max 30
        ("a" * 31, False),             # 31: above max
        ("ravi.k_01", True),
        ("ravi-k", False),             # hyphen not allowed
        ("ravi k", False),             # space
        ("", False),
        ("abc\n", False),              # trailing newline must not sneak past $
        ("ravi@x", False),
        ("राम", False),                # non-ASCII
    ],
)
def test_schema_profiles_username_format(username, ok):
    assert _row_ok("profiles", {"username": username}) is ok


def test_schema_profiles_username_format_anchored():
    pattern = next(
        _const(e.rexpr) for e in _checks("profiles")
        if isinstance(e, ast.A_Expr) and e.name[-1].sval == "~"
    )
    assert pattern.startswith("^") and pattern.endswith("$")


def test_schema_profiles_role_defaults_officer():
    col = _columns("profiles")["role"]
    assert col.typeName.names[-1].sval == "user_role"
    default = _col_constraints("profiles", "role", C.CONSTR_DEFAULT)[0].raw_expr
    assert _eval(default, {}) == "officer"
    assert _col_constraints("profiles", "role", C.CONSTR_NOTNULL)


# ---------------------------------------------------------------- AC 4: foreign keys
def _foreign_keys():
    """(table, column, target_schema, target_table, on_delete) for every FK."""
    out = []
    for tname in _tables():
        for cname, col in _columns(tname).items():
            for c in col.constraints or ():
                if c.contype == C.CONSTR_FOREIGN:
                    out.append((tname, cname, c.pktable.schemaname, c.pktable.relname, c.fk_del_action))
        for c in _table_constraints(tname, C.CONSTR_FOREIGN):
            for k in c.fk_attrs:
                out.append((tname, k.sval, c.pktable.schemaname, c.pktable.relname, c.fk_del_action))
    return out


def test_schema_profiles_id_cascades_from_auth_users():
    fk = [f for f in _foreign_keys() if f[0] == "profiles" and f[1] == "id"]
    assert fk == [("profiles", "id", "auth", "users", "c")]


def test_schema_business_fks_restrict():
    business = [f for f in _foreign_keys() if not (f[0] == "profiles" and f[1] == "id")]
    assert business
    bad = [f for f in business if f[4] != "r"]  # 'a' (no action default), 'c', 'n' all wrong
    assert not bad, bad


@pytest.mark.parametrize(
    "table,col,target",
    [
        ("shops", "created_by", "profiles"),
        ("attendance", "officer_id", "profiles"),
        ("visits", "attendance_id", "attendance"),
        ("visits", "shop_id", "shops"),
        ("visits", "officer_id", "profiles"),
        ("photos", "officer_id", "profiles"),
        ("photos", "attendance_id", "attendance"),
        ("photos", "visit_id", "visits"),
        ("location_pings", "officer_id", "profiles"),
        ("daily_reports", "officer_id", "profiles"),
    ],
)
def test_schema_fk_targets(table, col, target):
    assert any(f[0] == table and f[1] == col and f[3] == target for f in _foreign_keys())


def test_schema_no_cascade_except_auth_users():
    cascades = [f for f in _foreign_keys() if f[4] in ("c", "n", "d")]
    assert cascades == [("profiles", "id", "auth", "users", "c")]


# ---------------------------------------------------------------- AC 5: view
def test_schema_view_security_invoker():
    views = [s for s in STMTS if isinstance(s, ast.ViewStmt)]
    assert [v.view.relname for v in views] == ["officer_last_location"]
    opts = {o.defname: o.arg.sval for o in views[0].options or ()}
    assert opts.get("security_invoker", "").lower() in ("true", "on", "1")


def test_schema_every_view_is_security_invoker():
    # A future view without security_invoker would bypass RLS (runs as owner).
    for v in (s for s in STMTS if isinstance(s, ast.ViewStmt)):
        opts = {o.defname: o.arg.sval for o in v.options or ()}
        assert opts.get("security_invoker", "").lower() in ("true", "on", "1"), v.view.relname


def test_schema_view_reads_location_pings_only():
    view = next(s for s in STMTS if isinstance(s, ast.ViewStmt))
    rels = {n.relname for n in _walk(view.query) if isinstance(n, ast.RangeVar)}
    assert rels == {"location_pings"}


# ---------------------------------------------------------------- AC 6: functions
SECDEF_FUNCS = ("is_admin", "handle_new_user")


@pytest.mark.parametrize("name", SECDEF_FUNCS)
def test_schema_function_security_definer(name):
    opt = _fn_option(_function(name), "security")
    assert opt is not None and opt.arg.boolval is True


@pytest.mark.parametrize("name", SECDEF_FUNCS)
def test_schema_function_empty_search_path(name):
    opt = _fn_option(_function(name), "set")
    assert opt is not None
    assert opt.arg.name == "search_path"
    vals = [_const(a) for a in opt.arg.args]
    assert vals == [""], vals  # not 'public', not 'public, pg_temp'


def test_schema_every_security_definer_has_search_path():
    for fn in (s for s in STMTS if isinstance(s, ast.CreateFunctionStmt)):
        sec = _fn_option(fn, "security")
        if sec is not None and sec.arg.boolval:
            setopt = _fn_option(fn, "set")
            assert setopt is not None and setopt.arg.name == "search_path", fn.funcname[-1].sval


@pytest.mark.parametrize("name", SECDEF_FUNCS)
def test_schema_function_name_schema_qualified(name):
    assert _function(name).funcname[0].sval == "public"


def test_schema_is_admin_body_schema_qualified():
    body = pglast.parse_sql(_fn_body(_function("is_admin")))
    rels = [n for n in _walk(body) if isinstance(n, ast.RangeVar)]
    assert rels and all(r.schemaname for r in rels), rels
    calls = [n for n in _walk(body) if isinstance(n, ast.FuncCall)]
    assert any(tuple(s.sval for s in c.funcname) == ("auth", "uid") for c in calls)
    assert all(len(c.funcname) == 2 for c in calls), [c.funcname for c in calls]


def test_schema_is_admin_requires_active_admin():
    body = _fn_body(_function("is_admin"))
    assert re.search(r"role\s*=\s*'admin'", body)
    assert re.search(r"\bactive\b", body)
    assert re.search(r"id\s*=\s*auth\.uid\(\)", body)


def _handle_new_user_plpgsql():
    m = re.search(r"create function public\.handle_new_user.*?\$\$;", SQL, re.S | re.I)
    return pglast.parse_plpgsql(m.group(0))[0]["PLpgSQL_function"]


def _plpgsql_stmts():
    return _handle_new_user_plpgsql()["action"]["PLpgSQL_stmt_block"]["body"]


def _handle_new_user_insert():
    q = next(s for s in _plpgsql_stmts() if "PLpgSQL_stmt_execsql" in s)
    q = q["PLpgSQL_stmt_execsql"]["sqlstmt"]["PLpgSQL_expr"]["query"]
    return pglast.parse_sql(q)[0].stmt


def test_schema_handle_new_user_returns_trigger_plpgsql():
    fn = _function("handle_new_user")
    assert fn.returnType.names[-1].sval == "trigger"
    assert _fn_option(fn, "language").arg.sval == "plpgsql"


def test_schema_handle_new_user_role_never_from_user_metadata():
    body = _fn_body(_function("handle_new_user"))
    # Any spelling: ->>'role', -> 'role', #>> '{role}', ['role'].
    assert not re.search(r"raw_user_meta_data\s*(->>?|#>>?|\[)\s*'?\{?\s*role", body, re.I)
    assert "user_metadata" not in body.replace("raw_user_meta_data", "")


def test_schema_handle_new_user_role_source_is_app_metadata_default_officer():
    datums = _handle_new_user_plpgsql()["datums"]
    v_role = next(d["PLpgSQL_var"] for d in datums if d.get("PLpgSQL_var", {}).get("refname") == "v_role")
    expr = v_role["default_val"]["PLpgSQL_expr"]["query"]
    assert "raw_app_meta_data->>'role'" in expr
    assert "raw_user_meta_data" not in expr
    assert re.search(r"'officer'\s*\)\s*$", expr), expr  # coalesce fallback is officer
    assert re.search(r"nullif\(.*,\s*''\)", expr), "empty-string role must fall back to officer"


def test_schema_handle_new_user_insert_uses_v_role():
    ins = _handle_new_user_insert()
    assert ins.relation.schemaname == "public" and ins.relation.relname == "profiles"
    cols = [c.name for c in ins.cols]
    values = ins.selectStmt.valuesLists[0]
    role_expr = values[cols.index("role")]
    refs = [n for n in _walk(role_expr) if isinstance(n, ast.ColumnRef)]
    assert [tuple(f.sval for f in r.fields) for r in refs] == [("v_role",)]
    casts = [n for n in _walk(role_expr) if isinstance(n, ast.TypeCast)]
    assert casts and [s.sval for s in casts[0].typeName.names] == ["public", "user_role"]


def test_schema_handle_new_user_insert_columns_from_user_metadata_are_safe():
    """User metadata may feed username/full_name/hq, never role/active/id."""
    ins = _handle_new_user_insert()
    cols = [c.name for c in ins.cols]
    assert "active" not in cols
    values = ins.selectStmt.valuesLists[0]
    id_refs = [tuple(f.sval for f in n.fields) for n in _walk(values[cols.index("id")])
               if isinstance(n, ast.ColumnRef)]
    assert id_refs == [("new", "id")]


def test_schema_handle_new_user_validates_before_insert():
    kinds = [next(iter(s)) for s in _plpgsql_stmts()]
    insert_at = kinds.index("PLpgSQL_stmt_execsql")
    ifs = [s["PLpgSQL_stmt_if"] for s in _plpgsql_stmts()[:insert_at] if "PLpgSQL_stmt_if" in s]
    conds = [i["cond"]["PLpgSQL_expr"]["query"] for i in ifs]
    assert any("username" in c for c in conds), conds
    assert any("v_role" in c for c in conds), conds
    for i in ifs:
        raises = [b for b in i["then_body"] if "PLpgSQL_stmt_raise" in b]
        assert raises, i
        assert raises[0]["PLpgSQL_stmt_raise"]["elog_level"] == 21  # ERROR, not NOTICE/WARNING


def test_schema_handle_new_user_username_missing_or_empty_raises():
    cond = next(
        s["PLpgSQL_stmt_if"]["cond"]["PLpgSQL_expr"]["query"]
        for s in _plpgsql_stmts()
        if "PLpgSQL_stmt_if" in s and "username" in s["PLpgSQL_stmt_if"]["cond"]["PLpgSQL_expr"]["query"]
    )
    # Must cover both NULL (key absent) and '' (empty string).
    assert re.search(r"nullif\(\s*new\.raw_user_meta_data->>'username'\s*,\s*''\s*\)\s+is\s+null", cond) \
        or ("is null" in cond and "''" in cond), cond


def test_schema_handle_new_user_role_allowlist():
    cond = next(
        s["PLpgSQL_stmt_if"]["cond"]["PLpgSQL_expr"]["query"]
        for s in _plpgsql_stmts()
        if "PLpgSQL_stmt_if" in s and "v_role" in s["PLpgSQL_stmt_if"]["cond"]["PLpgSQL_expr"]["query"]
    )
    expr = pglast.parse_sql(f"select {cond}")[0].stmt.targetList[0].val
    assert isinstance(expr, ast.A_Expr) and expr.kind == enums.A_Expr_Kind.AEXPR_IN
    assert expr.name[-1].sval == "<>"  # NOT IN
    assert {_const(c) for c in expr.rexpr} == set(ENUM_LABELS["user_role"])


@pytest.mark.parametrize("name", SECDEF_FUNCS)
def test_schema_function_bodies_no_unqualified_tables(name):
    body = _fn_body(_function(name))
    for m in re.finditer(r"\b(?:from|into|join|update)\s+([a-z_][a-z0-9_.]*)", body, re.I):
        assert "." in m.group(1), f"unqualified relation {m.group(1)!r} in {name}"


def test_schema_trigger_on_auth_users_after_insert():
    trg = [s for s in STMTS if isinstance(s, ast.CreateTrigStmt)]
    assert len(trg) == 1
    t = trg[0]
    assert (t.relation.schemaname, t.relation.relname) == ("auth", "users")
    assert t.row is True
    assert t.events == 4  # TRIGGER_TYPE_INSERT only (no UPDATE: re-running would re-read metadata)
    assert t.timing == 0  # AFTER
    assert [s.sval for s in t.funcname] == ["public", "handle_new_user"]


# ---------------------------------------------------------------- AC 7: RLS, policies, grants
def _rls_tables():
    return {
        s.relation.relname
        for s in STMTS
        if isinstance(s, ast.AlterTableStmt)
        and any(c.subtype == enums.AlterTableType.AT_EnableRowSecurity for c in s.cmds)
    }


@pytest.mark.parametrize("table", TABLES)
def test_schema_rls_enabled(table):
    assert table in _rls_tables()


def test_schema_rls_never_disabled():
    for s in STMTS:
        if isinstance(s, ast.AlterTableStmt):
            for c in s.cmds:
                assert c.subtype not in (
                    enums.AlterTableType.AT_DisableRowSecurity,
                    enums.AlterTableType.AT_NoForceRowSecurity,
                )


def test_schema_rls_covers_any_new_table():
    # Guards against adding an 8th table and forgetting RLS on it.
    assert set(_tables()) <= _rls_tables()


def test_schema_no_policies_or_grants():
    for s in STMTS:
        assert not isinstance(s, (ast.CreatePolicyStmt, ast.AlterPolicyStmt, ast.GrantStmt,
                                  ast.GrantRoleStmt, ast.AlterDefaultPrivilegesStmt))
    assert not re.search(r"\bgrant\b", SQL, re.I)
    assert not re.search(r"\banon\b", re.sub(r"--[^\n]*", "", SQL), re.I)


# ---------------------------------------------------------------- AC 8: no secrets, no data
def test_schema_no_data_statements():
    for s in STMTS:
        assert not isinstance(s, (ast.InsertStmt, ast.UpdateStmt, ast.DeleteStmt, ast.CopyStmt))


def test_schema_no_secrets():
    lowered = SQL.lower()
    for marker in ("service_role_key", "eyjhbgci", "password", "secret", "api_key", "sk_live", "begin private key"):
        assert marker not in lowered, marker
    assert not re.search(r"[A-Za-z0-9+/]{40,}={0,2}", SQL)  # long base64-ish blobs
